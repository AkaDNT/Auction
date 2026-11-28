import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddListingUploadCancellation1795200000000 implements MigrationInterface {
  name = 'AddListingUploadCancellation1795200000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE listing.media_upload_intents
      ADD COLUMN cancelled_at timestamptz,
      ADD COLUMN orphan_cleanup_completed_at timestamptz,
      ADD COLUMN cleanup_lease_owner uuid,
      ADD COLUMN cleanup_lease_until timestamptz`);
    await queryRunner.query(`UPDATE listing.media_upload_intents
      SET cancelled_at=updated_at WHERE state='CANCELLED'`);
    await queryRunner.query(`ALTER TABLE listing.media_upload_intents
      ADD CONSTRAINT ck_listing_media_upload_cancelled_timestamp
        CHECK ((state='CANCELLED' AND cancelled_at IS NOT NULL)
          OR (state<>'CANCELLED' AND cancelled_at IS NULL)),
      ADD CONSTRAINT ck_listing_media_upload_orphan_cleanup_state
        CHECK (orphan_cleanup_completed_at IS NULL OR state='CANCELLED'),
      ADD CONSTRAINT ck_listing_media_upload_cleanup_lease
        CHECK ((cleanup_lease_owner IS NULL AND cleanup_lease_until IS NULL)
          OR (state='CANCELLED' AND orphan_cleanup_completed_at IS NULL
            AND cleanup_lease_owner IS NOT NULL AND cleanup_lease_until IS NOT NULL))`);
    await queryRunner.query(`CREATE INDEX ix_listing_cancelled_upload_cleanup
      ON listing.media_upload_intents(reconciliation_until,cleanup_lease_until,id)
      WHERE state='CANCELLED' AND orphan_cleanup_completed_at IS NULL`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX listing.ix_listing_cancelled_upload_cleanup');
    await queryRunner.query(`ALTER TABLE listing.media_upload_intents
      DROP CONSTRAINT ck_listing_media_upload_orphan_cleanup_state,
      DROP CONSTRAINT ck_listing_media_upload_cleanup_lease,
      DROP CONSTRAINT ck_listing_media_upload_cancelled_timestamp,
      DROP COLUMN cleanup_lease_until,
      DROP COLUMN cleanup_lease_owner,
      DROP COLUMN orphan_cleanup_completed_at,
      DROP COLUMN cancelled_at`);
  }
}
