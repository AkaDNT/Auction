import type { MigrationInterface, QueryRunner } from 'typeorm';
export class BindLoginAttemptSession1794528400000 implements MigrationInterface {
  name = 'BindLoginAttemptSession1794528400000';
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE identity.login_attempt_sessions (
      attempt_id uuid PRIMARY KEY REFERENCES identity.login_attempts(id),
      session_id uuid NOT NULL UNIQUE REFERENCES identity.sessions(id),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )`);
  }
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE identity.login_attempt_sessions');
  }
}
