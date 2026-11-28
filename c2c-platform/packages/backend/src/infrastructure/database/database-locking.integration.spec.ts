import { randomUUID } from 'node:crypto';

import type { DataSource, QueryRunner } from 'typeorm';

import { createIsolatedTestDataSource } from '../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from './migration-runner';

describe('PostgreSQL eligibility lock primitives', () => {
  let dataSource: DataSource;
  let reader: QueryRunner;
  let writer: QueryRunner;

  beforeAll(async () => {
    dataSource = await createIsolatedTestDataSource();
    await runMigrationsWithAdvisoryLock(dataSource);
    reader = dataSource.createQueryRunner();
    writer = dataSource.createQueryRunner();
    await Promise.all([reader.connect(), writer.connect()]);
  });

  afterEach(async () => {
    if (reader.isTransactionActive) await reader.rollbackTransaction();
    if (writer.isTransactionActive) await writer.rollbackTransaction();
  });

  afterAll(async () => {
    await Promise.all([reader?.release(), writer?.release()]);
    if (dataSource?.isInitialized) await dataSource.destroy();
  });

  async function waitUntilBackendIsBlocked(backendPid: number): Promise<void> {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const rows: Array<{ wait_event_type: string | null }> = await dataSource.query(
        `SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1`,
        [backendPid],
      );
      if (rows[0]?.wait_event_type === 'Lock') return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('writer did not reach the PostgreSQL lock wait barrier');
  }

  it('FOR SHARE eligibility read blocks a status writer using FOR NO KEY UPDATE', async () => {
    const userId = randomUUID();
    await dataSource.query(`INSERT INTO identity.users (id) VALUES ($1)`, [userId]);

    await reader.startTransaction();
    await reader.query(`SELECT id FROM identity.users WHERE id = $1 FOR SHARE`, [userId]);

    await writer.startTransaction();
    await writer.query(`SET LOCAL lock_timeout = '100ms'`);
    await expect(
      writer.query(
        `SELECT id FROM identity.users WHERE id = $1 FOR NO KEY UPDATE`,
        [userId],
      ),
    ).rejects.toMatchObject({ code: '55P03' });
    await writer.rollbackTransaction();

    await reader.commitTransaction();
    await writer.startTransaction();
    await expect(
      writer.query(
        `SELECT id FROM identity.users WHERE id = $1 FOR NO KEY UPDATE`,
        [userId],
      ),
    ).resolves.toHaveLength(1);
    await writer.commitTransaction();
  });

  it('reads clock_timestamp only after a conflicting row lock is released', async () => {
    const userId = randomUUID();
    await dataSource.query(`INSERT INTO identity.users (id) VALUES ($1)`, [userId]);
    const pidRows: Array<{ pid: number }> = await writer.query(
      `SELECT pg_backend_pid()::integer AS pid`,
    );

    await reader.startTransaction();
    await reader.query(
      `SELECT id FROM identity.users WHERE id = $1 FOR NO KEY UPDATE`,
      [userId],
    );
    await writer.startTransaction();
    const clockAfterLock = (async (): Promise<Array<{ database_time: Date }>> => {
      await writer.query(
        `SELECT id FROM identity.users WHERE id = $1 FOR SHARE`,
        [userId],
      );
      return writer.query(`SELECT clock_timestamp() AS database_time`);
    })();

    await waitUntilBackendIsBlocked(pidRows[0].pid);
    const releaseRows: Array<{ database_time: Date }> = await reader.query(
      `SELECT clock_timestamp() AS database_time`,
    );
    await reader.commitTransaction();
    const rows = await clockAfterLock;
    await writer.commitTransaction();

    expect(new Date(rows[0].database_time).getTime()).toBeGreaterThanOrEqual(
      new Date(releaseRows[0].database_time).getTime(),
    );
  });
});
