import { randomUUID } from 'node:crypto';
import type { MigrationInterface, QueryRunner } from 'typeorm';
import { DataSource } from 'typeorm';

import {
  createIsolatedTestDataSource,
  createTestSchema,
  dropTestSchema,
} from '../../../test/database-test-harness';
import { createPostgresDataSourceOptions } from './database.config';
import { runMigrationsWithAdvisoryLock } from './migration-runner';

class CreateMigrationLockProbe1783888800000 implements MigrationInterface {
  static schemaName: string;

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "${CreateMigrationLockProbe1783888800000.schemaName}".migration_probe (id integer PRIMARY KEY)`,
    );
    await queryRunner.query(
      `INSERT INTO "${CreateMigrationLockProbe1783888800000.schemaName}".migration_probe (id) VALUES (1)`,
    );
    await queryRunner.query('SELECT pg_sleep(0.2)');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TABLE "${CreateMigrationLockProbe1783888800000.schemaName}".migration_probe`,
    );
  }
}

describe('migration runner cross-process guard on PostgreSQL', () => {
  let dataSourceA: DataSource;
  let dataSourceB: DataSource;
  let schemaName: string;
  let migrationsTableName: string;

  beforeAll(async () => {
    const setupDataSource = await createIsolatedTestDataSource();
    schemaName = await createTestSchema(setupDataSource);
    migrationsTableName = `auction_test_migrations_${randomUUID().replaceAll('-', '')}`;
    CreateMigrationLockProbe1783888800000.schemaName = schemaName;

    const options = {
      ...createPostgresDataSourceOptions({ DATABASE_URL: process.env.TEST_DATABASE_URL }),
      migrations: [CreateMigrationLockProbe1783888800000],
      migrationsTableName,
    };
    dataSourceA = new DataSource(options);
    dataSourceB = new DataSource(options);
    await Promise.all([dataSourceA.initialize(), dataSourceB.initialize()]);
    await setupDataSource.destroy();
  });

  afterAll(async () => {
    if (dataSourceA?.isInitialized) {
      if (schemaName) await dropTestSchema(dataSourceA, schemaName);
      if (migrationsTableName) {
        await dataSourceA.query(`DROP TABLE IF EXISTS public."${migrationsTableName}"`);
      }
      await dataSourceA.destroy();
    }
    if (dataSourceB?.isInitialized) await dataSourceB.destroy();
  });

  it('serializes concurrent runners and applies each migration once', async () => {
    const outcomes = await Promise.allSettled([
      runMigrationsWithAdvisoryLock(dataSourceA),
      runMigrationsWithAdvisoryLock(dataSourceB),
    ]);

    expect(outcomes.map(({ status }) => status)).toEqual(['fulfilled', 'fulfilled']);
    const appliedCount = outcomes.reduce((total, outcome) => {
      return total + (outcome.status === 'fulfilled' ? outcome.value.length : 0);
    }, 0);
    expect(appliedCount).toBe(1);

    const rows: Array<{ count: string }> = await dataSourceA.query(
      `SELECT count(*)::text AS count FROM "${schemaName}".migration_probe`,
    );
    expect(rows[0].count).toBe('1');
  });
});
