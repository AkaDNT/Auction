import type { MigrationInterface, QueryRunner } from 'typeorm';
export class AddSessionCsrfHash1794528500000 implements MigrationInterface {
  name = 'AddSessionCsrfHash1794528500000';
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`ALTER TABLE identity.sessions ADD COLUMN csrf_token_hash varchar(64),
      ADD CONSTRAINT ck_identity_session_csrf_hash
      CHECK (csrf_token_hash IS NULL OR csrf_token_hash ~ '^[a-f0-9]{64}$')`);
  }
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('ALTER TABLE identity.sessions DROP CONSTRAINT ck_identity_session_csrf_hash, DROP COLUMN csrf_token_hash');
  }
}
