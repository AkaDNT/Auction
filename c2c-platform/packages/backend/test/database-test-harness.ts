import { randomUUID } from 'node:crypto';

import { DataSource } from 'typeorm';

import {
  assertSafeTestDatabaseTarget,
  createPostgresDataSource,
  createPostgresDataSourceOptions,
} from '../src/infrastructure/database/database.config';

const testSchemaPattern = /^auction_test_[a-f0-9]{32}$/;

export async function createDisposableTestDatabase(): Promise<{
  dataSource: DataSource;
  dispose: () => Promise<void>;
}> {
  const target = assertSafeTestDatabaseTarget(process.env.TEST_DATABASE_URL, process.env.DATABASE_URL);
  const admin = createAdminDataSource(target.toString());
  await admin.initialize();
  const name = `auction_test_${randomUUID().replaceAll('-', '')}`;
  let dataSource: DataSource | undefined;
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    target.pathname = `/${name}`;
    dataSource = createPostgresDataSource({ NODE_ENV: 'test', DATABASE_URL: target.toString() });
    await dataSource.initialize();
  } catch (error) {
    if (dataSource?.isInitialized) await dataSource.destroy();
    await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
    await admin.destroy();
    throw error;
  }
  const initialized = dataSource;
  return {
    dataSource: initialized,
    dispose: async () => {
      try {
        if (initialized.isInitialized) await initialized.destroy();
        await admin.query(`DROP DATABASE "${name}"`);
      } finally {
        await admin.destroy();
      }
    },
  };
}

export async function createIsolatedTestDataSource(
  env: NodeJS.ProcessEnv = process.env,
): Promise<DataSource> {
  const target = assertSafeTestDatabaseTarget(env.TEST_DATABASE_URL, env.DATABASE_URL);
  const dataSource = createPostgresDataSource({ ...env, DATABASE_URL: target.toString() });
  await dataSource.initialize();
  return dataSource;
}

function createAdminDataSource(databaseUrl: string): DataSource {
  const options = createPostgresDataSourceOptions({
    NODE_ENV: 'test',
    DATABASE_URL: databaseUrl,
    DATABASE_POOL_MAX: '1',
  });
  return new DataSource({
    ...options,
    extra: { ...options.extra, query_timeout: 30_000, statement_timeout: 30_000 },
  });
}

export async function createTestSchema(dataSource: DataSource): Promise<string> {
  const schemaName = `auction_test_${randomUUID().replaceAll('-', '')}`;
  await dataSource.query(`CREATE SCHEMA "${schemaName}"`);
  return schemaName;
}

export async function dropTestSchema(dataSource: DataSource, schemaName: string): Promise<void> {
  if (!testSchemaPattern.test(schemaName)) {
    throw new Error('Refusing to drop a schema outside the generated test namespace');
  }

  await dataSource.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
}
