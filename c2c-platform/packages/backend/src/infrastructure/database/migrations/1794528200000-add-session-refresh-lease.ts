import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddSessionRefreshLease1794528200000 implements MigrationInterface {
  name = 'AddSessionRefreshLease1794528200000';
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`ALTER TABLE identity.session_provider_tokens
      ADD COLUMN access_expires_at timestamptz,
      ADD COLUMN refresh_expires_at timestamptz,
      ADD COLUMN refresh_lease_token uuid,
      ADD COLUMN refresh_lease_until timestamptz,
      ADD CONSTRAINT ck_session_refresh_lease_pair CHECK (
        (refresh_lease_token IS NULL) = (refresh_lease_until IS NULL)
      )`);
    // Legacy expiry is not evidence of access-token lifetime. Leave unknown fields null;
    // the refresh consumer must require reauthentication for incomplete metadata.
  }
  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`ALTER TABLE identity.session_provider_tokens
      DROP CONSTRAINT ck_session_refresh_lease_pair,
      DROP COLUMN refresh_lease_until, DROP COLUMN refresh_lease_token,
      DROP COLUMN refresh_expires_at, DROP COLUMN access_expires_at`);
  }
}
