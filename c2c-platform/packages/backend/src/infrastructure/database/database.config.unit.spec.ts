import { DataSource } from 'typeorm';

import {
  assertSafeTestDatabaseTarget,
  createPostgresDataSource,
  createPostgresDataSourceOptions,
} from './database.config';
import { createIsolatedTestDataSource } from '../../../test/database-test-harness';

describe('PostgreSQL production configuration', () => {
  it('rejects a missing runtime URL without silently creating a datasource', () => {
    expect(() => createPostgresDataSource({})).toThrow(/DATABASE_URL/);
  });

  it('creates the production DataSource with migrations explicit and hidden retries disabled', () => {
    const dataSource = createPostgresDataSource({
      DATABASE_URL: 'postgres://auction:local-only@127.0.0.1:5432/auction',
    });

    expect(dataSource).toBeInstanceOf(DataSource);
    expect(dataSource.options).toMatchObject({
      type: 'postgres',
      synchronize: false,
      migrationsRun: false,
      installExtensions: false,
      parseInt8: false,
      migrationsTransactionMode: 'all',
    });
    expect(dataSource.options).not.toHaveProperty('maxTransactionRetries');
    expect(dataSource.options.poolSize).toBeGreaterThan(0);
    expect(dataSource.options.poolSize).toBeLessThanOrEqual(20);
  });

  it('rejects malformed connection URLs without echoing credentials', () => {
    const secretBearingUrl = 'postgres://secret-user:secret-password@host:not-a-port/auction';

    expect(() => createPostgresDataSourceOptions({ DATABASE_URL: secretBearingUrl }))
      .toThrow(/DATABASE_URL/);
    try {
      createPostgresDataSourceOptions({ DATABASE_URL: secretBearingUrl });
    } catch (error) {
      expect((error as Error).message).not.toContain('secret-password');
    }
  });

  it.each([
    ['remote host', 'postgres://test:fake@db.example.com:5432/auction_test_ci'],
    ['wrong database name', 'postgres://test:fake@127.0.0.1:5433/auction_dev'],
    [
      'same runtime database',
      'postgres://test:fake@127.0.0.1:5433/auction_test_ci',
      'postgres://auction:local-only@db.example.com:5432/auction_test_ci',
    ],
    ['unsupported protocol', 'mysql://test:fake@127.0.0.1:5433/auction_test_ci'],
  ])(
    'rejects an unsafe test target (%s) before any database connection',
    (_case, testUrl, runtimeUrl = 'postgres://auction:local-only@127.0.0.1:5432/auction') => {
    expect(() =>
        assertSafeTestDatabaseTarget(testUrl, runtimeUrl),
    ).toThrow();
    },
  );

  it('accepts only a loopback PostgreSQL database with the reserved test prefix', () => {
    const target = assertSafeTestDatabaseTarget(
      'postgres://auction_test:local-only@127.0.0.1:5433/auction_test_t03',
      'postgres://auction:local-only@127.0.0.1:5432/auction',
    );

    expect(target.protocol).toBe('postgres:');
    expect(target.hostname).toBe('127.0.0.1');
    expect(target.pathname).toBe('/auction_test_t03');
  });

  it('rejects a remote TEST_DATABASE_URL before initializing a DataSource', async () => {
    await expect(
      createIsolatedTestDataSource({
        TEST_DATABASE_URL: 'postgres://auction_test:fake@db.example.com:5432/auction_test_ci',
      }),
    ).rejects.toThrow(/loopback/);
  });

  it.each(['0', '-1', '1.5', '21', 'not-a-number'])(
    'rejects an unbounded database pool size (%s)',
    (poolSize) => {
      expect(() =>
        createPostgresDataSourceOptions({
          DATABASE_URL: 'postgres://auction:local-only@127.0.0.1:5432/auction',
          DATABASE_POOL_MAX: poolSize,
        }),
      ).toThrow(/DATABASE_POOL_MAX/);
    },
  );
});
