import type { DataSource } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';

describe('Session refresh persistence contract', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
  });
  afterAll(async () => { await dispose(); });
  it('provides distinct expiries and an all-or-none refresh lease', async () => {
    const rows = await db.query(`SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'identity' AND table_name = 'session_provider_tokens'
      AND column_name IN ('access_expires_at', 'refresh_expires_at', 'refresh_lease_token',
        'refresh_lease_until') ORDER BY column_name`);
    expect(rows.map((row: { column_name: string }) => row.column_name)).toEqual([
      'access_expires_at', 'refresh_expires_at', 'refresh_lease_token', 'refresh_lease_until',
    ]);
    const checks = await db.query(`SELECT conname FROM pg_constraint
      WHERE conrelid = 'identity.session_provider_tokens'::regclass
      AND conname = 'ck_session_refresh_lease_pair'`);
    expect(checks).toHaveLength(1);
  });
});
