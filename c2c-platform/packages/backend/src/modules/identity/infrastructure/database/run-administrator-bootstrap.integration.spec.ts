import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { runAdministratorBootstrap } from './run-administrator-bootstrap';

describe('Administrator bootstrap production entrypoint', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
  });
  afterAll(async () => { await dispose(); });

  it('enforces independent allowlist then invokes real transaction and closes its connection', async () => {
    const userId = randomUUID();
    await db.query('INSERT INTO identity.users (id, email_verified) VALUES ($1, true)', [userId]);
    await db.query(`INSERT INTO identity.user_identities
      (id, user_id, provider, provider_subject) VALUES ($1, $2, 'fixture', 'bootstrap')`,
    [randomUUID(), userId]);
    const env: NodeJS.ProcessEnv = {
      DATABASE_URL: (db.options as { url: string }).url,
      BOOTSTRAP_REQUEST: JSON.stringify({
        operationId: randomUUID(), userId, provider: 'fixture', subject: 'bootstrap',
        operatorReference: 'test-operator', reason: 'Initialize local administrator',
        confirmation: `BOOTSTRAP ADMIN ${userId}`,
      }),
    };
    await expect(runAdministratorBootstrap(env)).rejects.toThrow('Bootstrap identity is not allowlisted.');
    expect(await db.query('SELECT role_code FROM identity.role_grants')).toEqual([]);
    env.BOOTSTRAP_ALLOWLIST = JSON.stringify({ userId, provider: 'fixture', subject: 'bootstrap' });
    await runAdministratorBootstrap(env);
    await runAdministratorBootstrap(env);
    expect(await db.query('SELECT role_code FROM identity.role_grants')).toEqual([{ role_code: 'ADMIN' }]);
    expect(await db.query("SELECT count(*)::int AS count FROM integration.audit_logs WHERE action = 'identity.admin.bootstrapped'"))
      .toEqual([{ count: 1 }]);
  });
});
