import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateListingMediaFoundation1795130000000 implements MigrationInterface {
  name = 'CreateListingMediaFoundation1795130000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM listing.listing_media) THEN
          RAISE EXCEPTION 'Legacy listing media rows require an audited migration before media foundation can be applied.';
        END IF;
      END $$
    `);

    await queryRunner.query(`
      CREATE TABLE listing.media_owner_quotas (
        owner_user_id uuid CONSTRAINT pk_listing_media_owner_quotas PRIMARY KEY,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT fk_listing_media_owner_quotas_owner
          FOREIGN KEY (owner_user_id) REFERENCES identity.users(id),
        CONSTRAINT ck_listing_media_owner_quotas_timestamps CHECK (updated_at >= created_at)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE listing.media_manifests (
        id uuid CONSTRAINT pk_listing_media_manifests PRIMARY KEY,
        listing_id uuid NOT NULL,
        listing_version bigint NOT NULL,
        owner_user_id uuid NOT NULL,
        revision bigint NOT NULL DEFAULT 1,
        state text NOT NULL DEFAULT 'DRAFT',
        is_current boolean NOT NULL DEFAULT true,
        submitted_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_listing_media_manifests_listing_version_revision
          UNIQUE (listing_id, listing_version, revision),
        CONSTRAINT uq_listing_media_manifests_id_listing_version_owner
          UNIQUE (id, listing_id, listing_version, owner_user_id),
        CONSTRAINT fk_listing_media_manifests_listing_owner
          FOREIGN KEY (listing_id, owner_user_id)
          REFERENCES listing.listings(id, seller_user_id),
        CONSTRAINT fk_listing_media_manifests_listing_version
          FOREIGN KEY (listing_id, listing_version)
          REFERENCES listing.listing_versions(listing_id, version),
        CONSTRAINT ck_listing_media_manifests_revision CHECK (revision > 0),
        CONSTRAINT ck_listing_media_manifests_state
          CHECK (state IN ('DRAFT', 'SUBMITTED', 'SUPERSEDED')),
        CONSTRAINT ck_listing_media_manifests_submission
          CHECK ((state = 'DRAFT' AND submitted_at IS NULL)
              OR (state = 'SUBMITTED' AND submitted_at IS NOT NULL)
              OR state = 'SUPERSEDED'),
        CONSTRAINT ck_listing_media_manifests_timestamps
          CHECK (submitted_at IS NULL OR submitted_at >= created_at)
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_listing_media_manifests_current
      ON listing.media_manifests (listing_id, listing_version)
      WHERE is_current
    `);
    await queryRunner.query(`
      INSERT INTO listing.media_manifests
        (id, listing_id, listing_version, owner_user_id, revision, state, is_current, submitted_at, created_at)
      SELECT gen_random_uuid(), v.listing_id, v.version, l.seller_user_id, 1,
        CASE
          WHEN v.version <> l.current_version AND v.submitted_at IS NULL THEN 'SUPERSEDED'
          WHEN v.submitted_at IS NOT NULL THEN 'SUBMITTED'
          ELSE 'DRAFT'
        END,
        (v.version = l.current_version), v.submitted_at, v.created_at
      FROM listing.listing_versions v
      JOIN listing.listings l ON l.id = v.listing_id
    `);

    await queryRunner.query(`
      CREATE TABLE listing.media_upload_intents (
        id uuid CONSTRAINT pk_listing_media_upload_intents PRIMARY KEY,
        owner_user_id uuid NOT NULL,
        listing_id uuid NOT NULL,
        listing_version bigint NOT NULL,
        manifest_id uuid NOT NULL,
        expected_manifest_revision bigint NOT NULL,
        quarantine_bucket text NOT NULL,
        quarantine_key text NOT NULL,
        expected_bytes bigint NOT NULL,
        expected_content_type text NOT NULL,
        expected_sha256 char(64) NOT NULL,
        state text NOT NULL DEFAULT 'RESERVED',
        expires_at timestamptz NOT NULL,
        reconciliation_until timestamptz NOT NULL,
        source_version_id text,
        source_sha256 char(64),
        storage_completed_at timestamptz,
        event_received_at timestamptz,
        admitted_at timestamptz,
        processing_deadline timestamptz,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_listing_media_upload_intents_id_listing_owner
          UNIQUE (id, listing_id, owner_user_id),
        CONSTRAINT uq_listing_media_upload_intents_bucket_key UNIQUE (quarantine_bucket, quarantine_key),
        CONSTRAINT fk_listing_media_upload_intents_owner
          FOREIGN KEY (owner_user_id) REFERENCES identity.users(id),
        CONSTRAINT fk_listing_media_upload_intents_listing_owner
          FOREIGN KEY (listing_id, owner_user_id)
          REFERENCES listing.listings(id, seller_user_id),
        CONSTRAINT fk_listing_media_upload_intents_listing_version
          FOREIGN KEY (listing_id, listing_version)
          REFERENCES listing.listing_versions(listing_id, version),
        CONSTRAINT fk_listing_media_upload_intents_manifest
          FOREIGN KEY (manifest_id, listing_id, listing_version, owner_user_id)
          REFERENCES listing.media_manifests(id, listing_id, listing_version, owner_user_id),
        CONSTRAINT ck_listing_media_upload_intents_revision CHECK (expected_manifest_revision > 0),
        CONSTRAINT ck_listing_media_upload_intents_bucket CHECK (btrim(quarantine_bucket) <> ''),
        CONSTRAINT ck_listing_media_upload_intents_key CHECK (btrim(quarantine_key) <> ''),
        CONSTRAINT ck_listing_media_upload_intents_size CHECK (expected_bytes BETWEEN 1 AND 8388608),
        CONSTRAINT ck_listing_media_upload_intents_content_type
          CHECK (expected_content_type IN ('image/jpeg', 'image/png', 'image/webp')),
        CONSTRAINT ck_listing_media_upload_intents_sha256
          CHECK (expected_sha256 ~ '^[0-9a-f]{64}$'),
        CONSTRAINT ck_listing_media_upload_intents_state
          CHECK (state IN ('RESERVED', 'RECONCILIATION_PENDING', 'ADMITTED', 'EXPIRED', 'CANCELLED', 'REJECTED')),
        CONSTRAINT ck_listing_media_upload_intents_expiry
          CHECK (expires_at > created_at AND expires_at <= created_at + interval '15 minutes'),
        CONSTRAINT ck_listing_media_upload_intents_reconciliation_window
          CHECK (reconciliation_until = expires_at + interval '24 hours'),
        CONSTRAINT ck_listing_media_upload_intents_admission
          CHECK ((state = 'ADMITTED'
                  AND source_version_id IS NOT NULL AND btrim(source_version_id) <> ''
                  AND source_sha256 ~ '^[0-9a-f]{64}$'
                  AND storage_completed_at IS NOT NULL AND storage_completed_at < expires_at
                  AND admitted_at IS NOT NULL AND processing_deadline IS NOT NULL
                  AND processing_deadline >= admitted_at
                  AND processing_deadline <= admitted_at + interval '24 hours')
              OR (state <> 'ADMITTED'
                  AND source_version_id IS NULL AND source_sha256 IS NULL
                  AND storage_completed_at IS NULL AND admitted_at IS NULL
                  AND processing_deadline IS NULL)),
        CONSTRAINT ck_listing_media_upload_intents_timestamps
          CHECK (updated_at >= created_at AND (event_received_at IS NULL OR event_received_at >= created_at))
      )
    `);
    await queryRunner.query(`
      CREATE FUNCTION listing.set_media_reconciliation_deadline()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW.reconciliation_until := NEW.expires_at + interval '24 hours';
        RETURN NEW;
      END
      $$
    `);
    await queryRunner.query(`
      CREATE TRIGGER trg_listing_media_reconciliation_deadline
      BEFORE INSERT OR UPDATE OF expires_at ON listing.media_upload_intents
      FOR EACH ROW EXECUTE FUNCTION listing.set_media_reconciliation_deadline()
    `);
    await queryRunner.query(`
      CREATE INDEX ix_listing_media_upload_intents_owner_created
      ON listing.media_upload_intents (owner_user_id, created_at DESC)
    `);
    await queryRunner.query(`
      CREATE INDEX ix_listing_media_upload_intents_reconciliation
      ON listing.media_upload_intents (reconciliation_until, id)
      WHERE state IN ('RESERVED', 'RECONCILIATION_PENDING')
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX uq_listing_media_upload_intents_source_identity
      ON listing.media_upload_intents (quarantine_bucket, quarantine_key, source_version_id)
      WHERE source_version_id IS NOT NULL
    `);

    await queryRunner.query(`
      CREATE TABLE listing.media_assets (
        id uuid CONSTRAINT pk_listing_media_assets PRIMARY KEY,
        upload_intent_id uuid NOT NULL UNIQUE,
        owner_user_id uuid NOT NULL,
        listing_id uuid NOT NULL,
        source_bucket text NOT NULL,
        source_key text NOT NULL,
        source_version_id text NOT NULL,
        source_sha256 char(64) NOT NULL,
        original_bytes bigint NOT NULL,
        detected_content_type text,
        width integer,
        height integer,
        processor_version text,
        state text NOT NULL DEFAULT 'PENDING',
        deletion_started_at timestamptz,
        deleted_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_listing_media_assets_id_listing_owner UNIQUE (id, listing_id, owner_user_id),
        CONSTRAINT uq_listing_media_assets_id_intent UNIQUE (id, upload_intent_id),
        CONSTRAINT uq_listing_media_assets_source_identity
          UNIQUE (source_bucket, source_key, source_version_id),
        CONSTRAINT fk_listing_media_assets_intent
          FOREIGN KEY (upload_intent_id, listing_id, owner_user_id)
          REFERENCES listing.media_upload_intents(id, listing_id, owner_user_id),
        CONSTRAINT fk_listing_media_assets_owner
          FOREIGN KEY (owner_user_id) REFERENCES identity.users(id),
        CONSTRAINT fk_listing_media_assets_listing_owner
          FOREIGN KEY (listing_id, owner_user_id)
          REFERENCES listing.listings(id, seller_user_id),
        CONSTRAINT ck_listing_media_assets_bucket CHECK (btrim(source_bucket) <> ''),
        CONSTRAINT ck_listing_media_assets_key CHECK (btrim(source_key) <> ''),
        CONSTRAINT ck_listing_media_assets_version CHECK (btrim(source_version_id) <> ''),
        CONSTRAINT ck_listing_media_assets_sha256 CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
        CONSTRAINT ck_listing_media_assets_size CHECK (original_bytes BETWEEN 1 AND 8388608),
        CONSTRAINT ck_listing_media_assets_content_type
          CHECK (detected_content_type IN ('image/jpeg', 'image/png', 'image/webp')),
        CONSTRAINT ck_listing_media_assets_dimensions
          CHECK ((detected_content_type IS NULL AND width IS NULL AND height IS NULL)
              OR (detected_content_type IS NOT NULL AND width IS NOT NULL AND height IS NOT NULL
                  AND width BETWEEN 1 AND 24000 AND height BETWEEN 1 AND 24000
                  AND width::bigint * height <= 24000000)),
        CONSTRAINT ck_listing_media_assets_ready_metadata
          CHECK (state <> 'READY' OR (detected_content_type IS NOT NULL
              AND width IS NOT NULL AND height IS NOT NULL
              AND processor_version IS NOT NULL AND btrim(processor_version) <> '')),
        CONSTRAINT ck_listing_media_assets_state
          CHECK (state IN ('PENDING', 'PROCESSING', 'READY', 'REJECTED', 'DELETING', 'DELETED')),
        CONSTRAINT ck_listing_media_assets_deletion
          CHECK ((state IN ('DELETING', 'DELETED') AND deletion_started_at IS NOT NULL)
              OR (state NOT IN ('DELETING', 'DELETED') AND deletion_started_at IS NULL)),
        CONSTRAINT ck_listing_media_assets_deleted_at
          CHECK ((state = 'DELETED' AND deleted_at IS NOT NULL)
              OR (state <> 'DELETED' AND deleted_at IS NULL)),
        CONSTRAINT ck_listing_media_assets_timestamps
          CHECK (updated_at >= created_at AND (deleted_at IS NULL OR deleted_at >= deletion_started_at))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX ix_listing_media_assets_listing_state_created
      ON listing.media_assets (listing_id, state, created_at)
    `);
    await queryRunner.query(`
      CREATE INDEX ix_listing_media_assets_deletion_candidates
      ON listing.media_assets (deletion_started_at, id)
      WHERE state = 'DELETING'
    `);

    await queryRunner.query(`
      CREATE TABLE listing.media_manifest_items (
        id uuid CONSTRAINT pk_listing_media_manifest_items PRIMARY KEY,
        manifest_id uuid NOT NULL,
        listing_id uuid NOT NULL,
        listing_version bigint NOT NULL,
        owner_user_id uuid NOT NULL,
        asset_id uuid NOT NULL,
        position smallint NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_listing_media_manifest_items_position UNIQUE (manifest_id, position),
        CONSTRAINT uq_listing_media_manifest_items_asset UNIQUE (manifest_id, asset_id),
        CONSTRAINT fk_listing_media_manifest_items_manifest
          FOREIGN KEY (manifest_id, listing_id, listing_version, owner_user_id)
          REFERENCES listing.media_manifests(id, listing_id, listing_version, owner_user_id),
        CONSTRAINT fk_listing_media_manifest_items_asset
          FOREIGN KEY (asset_id, listing_id, owner_user_id)
          REFERENCES listing.media_assets(id, listing_id, owner_user_id),
        CONSTRAINT ck_listing_media_manifest_items_position CHECK (position BETWEEN 0 AND 7)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX ix_listing_media_manifest_items_listing_version
      ON listing.media_manifest_items (listing_id, listing_version, manifest_id)
    `);

    await queryRunner.query(`
      CREATE TABLE listing.media_asset_variants (
        id uuid CONSTRAINT pk_listing_media_asset_variants PRIMARY KEY,
        asset_id uuid NOT NULL,
        variant text NOT NULL,
        object_bucket text NOT NULL,
        object_key text NOT NULL,
        object_version_id text NOT NULL,
        sha256 char(64) NOT NULL,
        size_bytes bigint NOT NULL,
        width integer NOT NULL,
        height integer NOT NULL,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_listing_media_asset_variants_asset_variant UNIQUE (asset_id, variant),
        CONSTRAINT uq_listing_media_asset_variants_object UNIQUE (object_bucket, object_key, object_version_id),
        CONSTRAINT fk_listing_media_asset_variants_asset
          FOREIGN KEY (asset_id) REFERENCES listing.media_assets(id),
        CONSTRAINT ck_listing_media_asset_variants_variant CHECK (variant IN ('THUMBNAIL', 'DETAIL')),
        CONSTRAINT ck_listing_media_asset_variants_bucket CHECK (btrim(object_bucket) <> ''),
        CONSTRAINT ck_listing_media_asset_variants_key CHECK (btrim(object_key) <> ''),
        CONSTRAINT ck_listing_media_asset_variants_version CHECK (btrim(object_version_id) <> ''),
        CONSTRAINT ck_listing_media_asset_variants_sha256 CHECK (sha256 ~ '^[0-9a-f]{64}$'),
        CONSTRAINT ck_listing_media_asset_variants_size CHECK (size_bytes BETWEEN 1 AND 8388608),
        CONSTRAINT ck_listing_media_asset_variants_dimensions CHECK (width > 0 AND height > 0)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE listing.media_processing_jobs (
        id uuid CONSTRAINT pk_listing_media_processing_jobs PRIMARY KEY,
        intent_id uuid NOT NULL UNIQUE,
        asset_id uuid NOT NULL UNIQUE,
        source_bucket text NOT NULL,
        source_key text NOT NULL,
        source_version_id text NOT NULL,
        source_sha256 char(64) NOT NULL,
        storage_completed_at timestamptz NOT NULL,
        processing_deadline timestamptz NOT NULL,
        state text NOT NULL DEFAULT 'PENDING',
        attempts smallint NOT NULL DEFAULT 0,
        available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        lease_owner uuid,
        lease_until timestamptz,
        fencing_token bigint NOT NULL DEFAULT 0,
        terminal_reason text,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CONSTRAINT uq_listing_media_processing_jobs_source_identity
          UNIQUE (source_bucket, source_key, source_version_id),
        CONSTRAINT fk_listing_media_processing_jobs_intent
          FOREIGN KEY (intent_id) REFERENCES listing.media_upload_intents(id),
        CONSTRAINT fk_listing_media_processing_jobs_asset
          FOREIGN KEY (asset_id) REFERENCES listing.media_assets(id),
        CONSTRAINT fk_listing_media_processing_jobs_asset_intent
          FOREIGN KEY (asset_id, intent_id)
          REFERENCES listing.media_assets(id, upload_intent_id),
        CONSTRAINT ck_listing_media_processing_jobs_bucket CHECK (btrim(source_bucket) <> ''),
        CONSTRAINT ck_listing_media_processing_jobs_key CHECK (btrim(source_key) <> ''),
        CONSTRAINT ck_listing_media_processing_jobs_version CHECK (btrim(source_version_id) <> ''),
        CONSTRAINT ck_listing_media_processing_jobs_sha256 CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
        CONSTRAINT ck_listing_media_processing_jobs_deadline CHECK (processing_deadline >= storage_completed_at),
        CONSTRAINT ck_listing_media_processing_jobs_state
          CHECK (state IN ('PENDING', 'LEASED', 'SUCCEEDED', 'TERMINAL_FAILURE')),
        CONSTRAINT ck_listing_media_processing_jobs_attempts CHECK (attempts BETWEEN 0 AND 5),
        CONSTRAINT ck_listing_media_processing_jobs_fence CHECK (fencing_token >= 0),
        CONSTRAINT ck_listing_media_processing_jobs_lease
          CHECK ((state = 'LEASED' AND lease_owner IS NOT NULL AND lease_until IS NOT NULL)
              OR (state <> 'LEASED' AND lease_owner IS NULL AND lease_until IS NULL)),
        CONSTRAINT ck_listing_media_processing_jobs_terminal
          CHECK ((state = 'TERMINAL_FAILURE' AND terminal_reason IS NOT NULL AND btrim(terminal_reason) <> '')
              OR (state <> 'TERMINAL_FAILURE' AND terminal_reason IS NULL)),
        CONSTRAINT ck_listing_media_processing_jobs_timestamps CHECK (updated_at >= created_at)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX ix_listing_media_processing_jobs_claim
      ON listing.media_processing_jobs (available_at, id)
      WHERE state = 'PENDING'
    `);
    await queryRunner.query(`
      CREATE INDEX ix_listing_media_processing_jobs_expired_lease
      ON listing.media_processing_jobs (lease_until, id)
      WHERE state = 'LEASED'
    `);

    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION listing.guard_media_manifest_item()
      RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        manifest_state text;
        asset_state text;
      BEGIN
        SELECT state INTO manifest_state FROM listing.media_manifests
        WHERE id = NEW.manifest_id FOR SHARE;
        IF manifest_state IS DISTINCT FROM 'DRAFT' THEN
          RAISE EXCEPTION 'Media manifest is not mutable.' USING ERRCODE = '23514';
        END IF;

        SELECT state INTO asset_state FROM listing.media_assets
        WHERE id = NEW.asset_id FOR SHARE;
        IF asset_state IS DISTINCT FROM 'READY' THEN
          RAISE EXCEPTION 'Only READY media assets can be referenced.' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END $$
    `);
    await queryRunner.query(`
      CREATE TRIGGER trg_listing_media_manifest_items_guard_insert
      BEFORE INSERT OR UPDATE ON listing.media_manifest_items
      FOR EACH ROW EXECUTE FUNCTION listing.guard_media_manifest_item()
    `);
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION listing.guard_media_manifest_item_delete()
      RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        manifest_state text;
      BEGIN
        SELECT state INTO manifest_state FROM listing.media_manifests
        WHERE id = OLD.manifest_id FOR SHARE;
        IF manifest_state IS DISTINCT FROM 'DRAFT' THEN
          RAISE EXCEPTION 'Media manifest is not mutable.' USING ERRCODE = '23514';
        END IF;
        RETURN OLD;
      END $$
    `);
    await queryRunner.query(`
      CREATE TRIGGER trg_listing_media_manifest_items_guard_delete
      BEFORE DELETE ON listing.media_manifest_items
      FOR EACH ROW EXECUTE FUNCTION listing.guard_media_manifest_item_delete()
    `);
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION listing.guard_media_manifest_submission()
      RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        item_count integer;
        non_ready_count integer;
      BEGIN
        IF OLD.state <> 'DRAFT' OR NEW.state <> 'SUBMITTED' OR NEW.submitted_at IS NULL THEN
          RAISE EXCEPTION 'Only a DRAFT media manifest can be submitted.' USING ERRCODE = '23514';
        END IF;

        SELECT count(*)::integer,
          count(*) FILTER (WHERE a.state <> 'READY')::integer
        INTO item_count, non_ready_count
        FROM listing.media_manifest_items i
        JOIN listing.media_assets a ON a.id = i.asset_id
        WHERE i.manifest_id = NEW.id;
        IF item_count NOT BETWEEN 1 AND 8 OR non_ready_count <> 0 THEN
          RAISE EXCEPTION 'A submitted media manifest requires one to eight READY assets.' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END $$
    `);
    await queryRunner.query(`
      CREATE TRIGGER trg_listing_media_manifests_submit
      BEFORE UPDATE OF state, submitted_at ON listing.media_manifests
      FOR EACH ROW WHEN (NEW.state = 'SUBMITTED')
      EXECUTE FUNCTION listing.guard_media_manifest_submission()
    `);
    await queryRunner.query(`
      CREATE OR REPLACE FUNCTION listing.guard_media_asset_state()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF (OLD.state = 'DELETED' AND NEW.state <> 'DELETED')
          OR (OLD.state = 'DELETING' AND NEW.state NOT IN ('DELETING', 'DELETED')) THEN
          RAISE EXCEPTION 'A media asset pending deletion cannot be revived.' USING ERRCODE = '23514';
        END IF;

        IF NEW.state <> 'READY' AND EXISTS (
          SELECT 1 FROM listing.media_manifest_items WHERE asset_id = NEW.id
        ) THEN
          RAISE EXCEPTION 'A referenced media asset cannot leave READY state.' USING ERRCODE = '23514';
        END IF;

        IF NEW.state = 'DELETING' AND (
          EXISTS (SELECT 1 FROM listing.media_processing_jobs
                  WHERE asset_id = NEW.id AND state IN ('PENDING', 'LEASED'))
          OR EXISTS (SELECT 1 FROM listing.media_upload_intents
                     WHERE id = NEW.upload_intent_id AND state IN ('RESERVED', 'RECONCILIATION_PENDING'))
        ) THEN
          RAISE EXCEPTION 'A media asset with active work cannot be deleted.' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END $$
    `);
    await queryRunner.query(`
      CREATE TRIGGER trg_listing_media_assets_state
      BEFORE UPDATE OF state ON listing.media_assets
      FOR EACH ROW EXECUTE FUNCTION listing.guard_media_asset_state()
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE listing.media_processing_jobs');
    await queryRunner.query('DROP TABLE listing.media_asset_variants');
    await queryRunner.query('DROP TABLE listing.media_manifest_items');
    await queryRunner.query('DROP TABLE listing.media_assets');
    await queryRunner.query('DROP TABLE listing.media_upload_intents');
    await queryRunner.query('DROP TABLE listing.media_manifests');
    await queryRunner.query('DROP TABLE listing.media_owner_quotas');
    await queryRunner.query('DROP FUNCTION listing.guard_media_asset_state()');
    await queryRunner.query('DROP FUNCTION listing.guard_media_manifest_submission()');
    await queryRunner.query('DROP FUNCTION listing.guard_media_manifest_item_delete()');
    await queryRunner.query('DROP FUNCTION listing.guard_media_manifest_item()');
    await queryRunner.query('DROP FUNCTION listing.set_media_reconciliation_deadline()');
  }
}
