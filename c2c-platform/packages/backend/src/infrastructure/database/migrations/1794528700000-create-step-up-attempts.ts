import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateStepUpAttempts1794528700000 implements MigrationInterface {
  name = 'CreateStepUpAttempts1794528700000';
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE identity.step_up_attempts (
      attempt_id uuid PRIMARY KEY REFERENCES identity.login_attempts(id),
      session_id uuid NOT NULL REFERENCES identity.sessions(id),
      activated_session_id uuid REFERENCES identity.sessions(id),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )`);
    await runner.query('CREATE INDEX ix_identity_step_up_session ON identity.step_up_attempts(session_id)');
  }
  async down(runner: QueryRunner): Promise<void> { await runner.query('DROP TABLE identity.step_up_attempts'); }
}
