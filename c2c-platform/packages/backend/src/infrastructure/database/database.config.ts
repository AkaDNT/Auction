import path from 'node:path';
import { DataSource, type DataSourceOptions } from 'typeorm';

type PostgresOptions = Extract<DataSourceOptions, { type: 'postgres' }>;
const testDatabaseNamePattern = /^auction_test_[a-z0-9_]+$/i;
const testDatabaseHosts = new Set(['127.0.0.1', 'localhost', '::1']);

function parsePostgresUrl(variableName: string, value: string | undefined): URL {
  if (!value?.trim()) {
    throw new Error(`${variableName} is required`);
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${variableName} must be a valid PostgreSQL connection URL`);
  }

  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error(`${variableName} must use the PostgreSQL protocol`);
  }

  if (!url.hostname || !url.username || url.hash) {
    throw new Error(`${variableName} must identify a PostgreSQL host, user, and database`);
  }

  let databaseName: string;
  try {
    databaseName = decodeURIComponent(url.pathname.slice(1));
  } catch {
    throw new Error(`${variableName} must identify a valid database name`);
  }

  if (!databaseName || databaseName.includes('/') || databaseName.includes('\\')) {
    throw new Error(`${variableName} must identify exactly one database name`);
  }

  return url;
}

function parsePoolSize(value: string | undefined): number {
  if (value === undefined || value === '') return 5;

  const poolSize = Number(value);
  if (!Number.isInteger(poolSize) || poolSize < 1 || poolSize > 20) {
    throw new Error('DATABASE_POOL_MAX must be an integer between 1 and 20');
  }

  return poolSize;
}

function getDatabaseName(url: URL): string {
  return decodeURIComponent(url.pathname.slice(1));
}

export function createPostgresDataSourceOptions(
  env: NodeJS.ProcessEnv = process.env,
): PostgresOptions {
  const url = parsePostgresUrl('DATABASE_URL', env.DATABASE_URL);

  return {
    type: 'postgres',
    url: url.toString(),
    applicationName: 'auction-backend',
    connectTimeoutMS: 5_000,
    poolSize: parsePoolSize(env.DATABASE_POOL_MAX),
    extra: {
      query_timeout: 2_000,
      statement_timeout: 2_000,
    },
    synchronize: false,
    migrationsRun: false,
    migrations: [path.join(__dirname, 'migrations/**/*{.js,.ts}')],
    migrationsTableName: 'typeorm_migrations',
    migrationsTransactionMode: 'all',
    installExtensions: false,
    parseInt8: false,
  };
}

export function createPostgresDataSource(
  env: NodeJS.ProcessEnv = process.env,
): DataSource {
  return new DataSource(createPostgresDataSourceOptions(env));
}

export function assertSafeTestDatabaseTarget(
  testDatabaseUrl: string | undefined,
  runtimeDatabaseUrl: string | undefined,
): URL {
  const target = parsePostgresUrl('TEST_DATABASE_URL', testDatabaseUrl);
  const host = target.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!testDatabaseHosts.has(host)) {
    throw new Error('TEST_DATABASE_URL host must be loopback');
  }

  const databaseName = getDatabaseName(target);
  if (!testDatabaseNamePattern.test(databaseName)) {
    throw new Error('TEST_DATABASE_URL database name must start with auction_test_');
  }

  if ([...target.searchParams.keys()].length > 0) {
    throw new Error('TEST_DATABASE_URL must not override its target with query parameters');
  }

  if (runtimeDatabaseUrl) {
    const runtimeTarget = parsePostgresUrl('DATABASE_URL', runtimeDatabaseUrl);
    if (getDatabaseName(runtimeTarget) === databaseName) {
      throw new Error('TEST_DATABASE_URL must not point to the runtime database');
    }
  }

  return target;
}
