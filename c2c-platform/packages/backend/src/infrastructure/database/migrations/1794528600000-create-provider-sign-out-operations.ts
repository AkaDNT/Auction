import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateProviderSignOutOperations1794528600000 implements MigrationInterface {
  name = 'CreateProviderSignOutOperations1794528600000';
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`ALTER TABLE identity.sessions
      ADD CONSTRAINT uq_identity_sessions_id_user UNIQUE (id, user_id)`);
    await runner.query(`CREATE TABLE identity.provider_sign_out_operations (
      id uuid PRIMARY KEY,
      user_id uuid NOT NULL REFERENCES identity.users(id),
      request_session_id uuid NOT NULL,
      scope varchar(16) NOT NULL CHECK (scope IN ('CURRENT', 'ALL')),
      status varchar(32) NOT NULL CHECK (status IN ('PENDING', 'IN_PROGRESS', 'REVIEW_REQUIRED', 'COMPLETED')),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      completed_at timestamptz,
      lease_token uuid,
      lease_until timestamptz,
      attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      last_error_code varchar(64) CHECK (last_error_code IS NULL OR last_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
      CONSTRAINT fk_identity_sign_out_session_owner FOREIGN KEY (request_session_id, user_id)
        REFERENCES identity.sessions(id, user_id),
      CONSTRAINT uq_identity_sign_out_request UNIQUE (request_session_id, scope),
      CONSTRAINT ck_identity_sign_out_completion CHECK ((status = 'COMPLETED') = (completed_at IS NOT NULL)),
      CONSTRAINT ck_identity_sign_out_lease_pair CHECK ((lease_token IS NULL) = (lease_until IS NULL)),
      CONSTRAINT ck_identity_sign_out_lease_state CHECK ((status = 'IN_PROGRESS') = (lease_token IS NOT NULL))
    )`);
    await runner.query(`CREATE UNIQUE INDEX uq_identity_sign_out_global_active
      ON identity.provider_sign_out_operations(user_id) WHERE scope = 'ALL' AND status <> 'COMPLETED'`);
    await runner.query(`CREATE INDEX ix_identity_sign_out_user_completed
      ON identity.provider_sign_out_operations(user_id, completed_at DESC)
      WHERE scope = 'ALL' AND status = 'COMPLETED'`);
  }
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE identity.provider_sign_out_operations');
    await runner.query('ALTER TABLE identity.sessions DROP CONSTRAINT uq_identity_sessions_id_user');
  }
}
