import type { MigrationInterface, QueryRunner } from 'typeorm';
export class CreateLoginAttempts1794528300000 implements MigrationInterface {
  name = 'CreateLoginAttempts1794528300000';
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE identity.login_attempts (
      id uuid PRIMARY KEY, state_hash varchar(64) NOT NULL UNIQUE,
      binding_hash varchar(64) NOT NULL, encrypted_payload bytea NOT NULL,
      key_version integer NOT NULL CHECK (key_version > 0),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '5 minutes'),
      consumed_at timestamptz,
      CHECK (octet_length(encrypted_payload) > 0),
      CHECK (expires_at > created_at), CHECK (consumed_at IS NULL OR consumed_at >= created_at)
    )`);
  }
  async down(runner: QueryRunner): Promise<void> { await runner.query('DROP TABLE identity.login_attempts'); }
}
