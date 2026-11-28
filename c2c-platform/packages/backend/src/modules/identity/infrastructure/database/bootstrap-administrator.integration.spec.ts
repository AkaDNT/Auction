import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { BootstrapAdministrator } from './bootstrap-administrator';

describe('Administrator bootstrap transaction', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
  });
  afterAll(async () => { await dispose(); });

  it('rejects missing confirmation before granting any role', async () => {
    const command = new BootstrapAdministrator(new TypeOrmUnitOfWork(db));
    await expect(command.execute({
      operationId: randomUUID(), userId: randomUUID(), provider: 'fixture',
      subject: 'unknown', operatorReference: 'operator', reason: 'Initial admin',
      confirmation: '',
    })).rejects.toThrow('Administrator bootstrap confirmation and provenance are required.');
    expect(await db.query('SELECT count(*)::int AS count FROM identity.administrator_bootstrap'))
      .toEqual([{ count: 0 }]);
  });

  it('rolls back an ineligible target without consuming bootstrap', async () => {
    const userId = randomUUID();
    await db.query('INSERT INTO identity.users (id) VALUES ($1)', [userId]);
    const command = new BootstrapAdministrator(new TypeOrmUnitOfWork(db));
    await expect(command.execute({
      operationId: randomUUID(), userId, provider: 'fixture', subject: 'missing',
      operatorReference: 'operator', reason: 'Initial admin',
      confirmation: `BOOTSTRAP ADMIN ${userId}`,
    })).rejects.toThrow('Administrator bootstrap target is not eligible.');
    expect(await db.query('SELECT count(*)::int AS count FROM identity.administrator_bootstrap'))
      .toEqual([{ count: 0 }]);
    expect(await db.query('SELECT role_code FROM identity.role_grants WHERE user_id = $1', [userId]))
      .toEqual([]);
  });

  it('commits one grant and audit for concurrent identical bootstrap retries', async () => {
    const userId = randomUUID();
    await db.query('INSERT INTO identity.users (id, email_verified) VALUES ($1, true)', [userId]);
    await db.query(`INSERT INTO identity.user_identities
      (id, user_id, provider, provider_subject) VALUES ($1, $2, 'fixture', 'admin')`,
    [randomUUID(), userId]);
    const command = new BootstrapAdministrator(new TypeOrmUnitOfWork(db));
    const request = {
      operationId: randomUUID(), userId, provider: 'fixture', subject: 'admin',
      operatorReference: 'local-test-operator', reason: 'Initial administrator',
      confirmation: `BOOTSTRAP ADMIN ${userId}`,
    };
    await Promise.all([command.execute(request), command.execute(request)]);
    expect(await db.query("SELECT role_code FROM identity.role_grants WHERE user_id = $1", [userId]))
      .toEqual([{ role_code: 'ADMIN' }]);
    expect(await db.query("SELECT count(*)::int AS count FROM integration.audit_logs WHERE action = 'identity.admin.bootstrapped'"))
      .toEqual([{ count: 1 }]);
    await expect(command.execute({ ...request, operationId: randomUUID() }))
      .rejects.toThrow('Administrator bootstrap has already completed.');
  });
});
