import type { MigrationInterface, QueryRunner } from 'typeorm';

export class FreezeSubmittedListingSnapshots1795400000000 implements MigrationInterface {
  name = 'FreezeSubmittedListingSnapshots1795400000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM listing.media_manifests
          WHERE state='SUBMITTED'
          GROUP BY listing_id,listing_version
          HAVING count(*) > 1
        ) THEN
          RAISE EXCEPTION 'Duplicate submitted listing media snapshots require audited resolution.';
        END IF;
      END $$`);
    await queryRunner.query(`CREATE UNIQUE INDEX uq_listing_media_manifests_submitted_version
      ON listing.media_manifests(listing_id,listing_version) WHERE state='SUBMITTED'`);

    await queryRunner.query(`CREATE OR REPLACE FUNCTION listing.guard_submitted_manifest_snapshot()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP='INSERT' THEN
          IF NEW.state='SUBMITTED' OR NEW.submitted_at IS NOT NULL THEN
            RAISE EXCEPTION 'A media snapshot must be submitted from its draft state.' USING ERRCODE='23514';
          END IF;
          RETURN NEW;
        END IF;

        IF TG_OP='DELETE' THEN
          IF OLD.state='SUBMITTED' THEN
            RAISE EXCEPTION 'A submitted media snapshot is immutable.' USING ERRCODE='23514';
          END IF;
          RETURN OLD;
        END IF;

        IF OLD.state='SUBMITTED' AND (
          NEW.id IS DISTINCT FROM OLD.id OR
          NEW.listing_id IS DISTINCT FROM OLD.listing_id OR
          NEW.listing_version IS DISTINCT FROM OLD.listing_version OR
          NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id OR
          NEW.revision IS DISTINCT FROM OLD.revision OR
          NEW.state IS DISTINCT FROM OLD.state OR
          NEW.submitted_at IS DISTINCT FROM OLD.submitted_at OR
          NEW.created_at IS DISTINCT FROM OLD.created_at OR
          (OLD.is_current IS FALSE AND NEW.is_current IS TRUE)
        ) THEN
          RAISE EXCEPTION 'A submitted media snapshot is immutable.' USING ERRCODE='23514';
        END IF;

        RETURN NEW;
      END $$`);
    await queryRunner.query(`CREATE TRIGGER trg_listing_media_manifests_snapshot_guard
      BEFORE INSERT OR UPDATE OR DELETE ON listing.media_manifests
      FOR EACH ROW EXECUTE FUNCTION listing.guard_submitted_manifest_snapshot()`);

    await queryRunner.query(`CREATE OR REPLACE FUNCTION listing.guard_submitted_listing_version()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP='INSERT' THEN
          RETURN NEW;
        END IF;

        IF TG_OP='DELETE' THEN
          IF OLD.submitted_at IS NOT NULL THEN
            RAISE EXCEPTION 'A submitted listing version is immutable.' USING ERRCODE='23514';
          END IF;
          RETURN OLD;
        END IF;

        IF OLD.submitted_at IS NOT NULL AND (
          NEW.listing_id IS DISTINCT FROM OLD.listing_id OR
          NEW.version IS DISTINCT FROM OLD.version OR
          NEW.title IS DISTINCT FROM OLD.title OR
          NEW.description IS DISTINCT FROM OLD.description OR
          NEW.category_code IS DISTINCT FROM OLD.category_code OR
          NEW.condition_code IS DISTINCT FROM OLD.condition_code OR
          NEW.submitted_at IS DISTINCT FROM OLD.submitted_at OR
          NEW.created_at IS DISTINCT FROM OLD.created_at
        ) THEN
          RAISE EXCEPTION 'A submitted listing version is immutable.' USING ERRCODE='23514';
        END IF;

        RETURN NEW;
      END $$`);
    await queryRunner.query(`CREATE TRIGGER trg_listing_versions_submitted_guard
      BEFORE INSERT OR UPDATE OR DELETE ON listing.listing_versions
      FOR EACH ROW EXECUTE FUNCTION listing.guard_submitted_listing_version()`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TRIGGER trg_listing_versions_submitted_guard ON listing.listing_versions');
    await queryRunner.query('DROP FUNCTION listing.guard_submitted_listing_version()');
    await queryRunner.query('DROP TRIGGER trg_listing_media_manifests_snapshot_guard ON listing.media_manifests');
    await queryRunner.query('DROP FUNCTION listing.guard_submitted_manifest_snapshot()');
    await queryRunner.query('DROP INDEX listing.uq_listing_media_manifests_submitted_version');
  }
}
