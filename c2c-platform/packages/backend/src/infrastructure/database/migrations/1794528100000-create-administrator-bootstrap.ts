import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateAdministratorBootstrap1794528100000 implements MigrationInterface {
  name = 'CreateAdministratorBootstrap1794528100000';
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE identity.administrator_bootstrap (
      singleton boolean PRIMARY KEY CHECK (singleton = true),
      operation_id uuid NOT NULL UNIQUE,
      request_hash varchar(64) NOT NULL,
      user_id uuid NOT NULL REFERENCES identity.users(id),
      completed_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )`);
  }
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE identity.administrator_bootstrap');
  }
}
