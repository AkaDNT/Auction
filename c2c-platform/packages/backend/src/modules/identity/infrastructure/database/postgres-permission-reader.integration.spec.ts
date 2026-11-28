import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { PostgresPermissionReader } from './postgres-permission-reader';

describe('Production PostgreSQL permission reader', () => {
  let dataSource: DataSource;
  let dispose: () => Promise<void>;
  const reader = new PostgresPermissionReader();
  beforeAll(async () => {
    ({ dataSource, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(dataSource);
  });
  afterAll(async () => { await dispose(); });

  async function account(role: string): Promise<string> {
    const id = randomUUID();
    await dataSource.query('INSERT INTO identity.users (id) VALUES ($1)', [id]);
    await dataSource.query(
      'INSERT INTO identity.role_grants (user_id, role_code) VALUES ($1, $2)', [id, role],
    );
    return id;
  }

  it('reads explicit DB mapping and does not infer privileges from ADMIN', async () => {
    const id = await account('ADMIN');
    await new TypeOrmUnitOfWork(dataSource).execute(async (manager) => {
      expect(await reader.readForAccount(manager, id)).toEqual([
        'identity.role.grant', 'identity.role.revoke', 'listing.review', 'listing.suspend', 'seller.review',
      ]);
      await manager.query(
        "DELETE FROM identity.role_permissions WHERE role_code = 'ADMIN' AND permission_code = 'seller.review'",
      );
      expect(await reader.readForAccount(manager, id)).not.toContain('seller.review');
      // Restore the shared fixture before commit.
      await manager.query(
        "INSERT INTO identity.role_permissions VALUES ('ADMIN', 'seller.review')",
      );
    });
  });

  it('returns no privileged permission for USER', async () => {
    const id = await account('USER');
    await new TypeOrmUnitOfWork(dataSource).execute(async (manager) => {
      expect(await reader.readForAccount(manager, id)).toEqual([]);
    });
  });

  it('holds the account share lock until the sensitive transaction commits', async () => {
    const id = await account('MODERATOR');
    const reading = dataSource.createQueryRunner();
    const writing = dataSource.createQueryRunner();
    await reading.connect();
    await writing.connect();
    try {
      await reading.startTransaction('READ COMMITTED');
      expect(await reader.readForAccount(reading.manager, id)).toEqual(['listing.review', 'seller.review']);
      await writing.startTransaction('READ COMMITTED');
      await expect(writing.query(
        'SELECT id FROM identity.users WHERE id = $1 FOR NO KEY UPDATE NOWAIT', [id],
      )).rejects.toMatchObject({ driverError: { code: '55P03' } });
      await writing.rollbackTransaction();
      await reading.commitTransaction();
      await writing.startTransaction('READ COMMITTED');
      await writing.query(
        'SELECT id FROM identity.users WHERE id = $1 FOR NO KEY UPDATE NOWAIT', [id],
      );
      await writing.query('DELETE FROM identity.role_grants WHERE user_id = $1', [id]);
      await writing.commitTransaction();
      await new TypeOrmUnitOfWork(dataSource).execute(async (manager) => {
        expect(await reader.readForAccount(manager, id)).toEqual([]);
      });
    } finally {
      if (reading.isTransactionActive) await reading.rollbackTransaction();
      if (writing.isTransactionActive) await writing.rollbackTransaction();
      await reading.release();
      await writing.release();
    }
  });

  it('holds current role grants so a committed revoke cannot overtake a privileged command', async () => {
    const id = await account('MODERATOR');
    const reading = dataSource.createQueryRunner();
    const writing = dataSource.createQueryRunner();
    await reading.connect();
    await writing.connect();
    try {
      await reading.startTransaction('READ COMMITTED');
      expect(await reader.readForAccount(reading.manager, id)).toEqual(['listing.review', 'seller.review']);

      await writing.startTransaction('READ COMMITTED');
      await writing.query("SET LOCAL lock_timeout = '100ms'");
      await expect(writing.query(
        'DELETE FROM identity.role_grants WHERE user_id = $1 AND role_code = $2', [id, 'MODERATOR'],
      )).rejects.toMatchObject({ driverError: { code: '55P03' } });
      await writing.rollbackTransaction();

      await reading.commitTransaction();
      await writing.startTransaction('READ COMMITTED');
      await writing.query('DELETE FROM identity.role_grants WHERE user_id = $1 AND role_code = $2', [id, 'MODERATOR']);
      await writing.commitTransaction();
      await new TypeOrmUnitOfWork(dataSource).execute(async manager => {
        expect(await reader.readForAccount(manager, id)).toEqual([]);
      });
    } finally {
      if (reading.isTransactionActive) await reading.rollbackTransaction();
      if (writing.isTransactionActive) await writing.rollbackTransaction();
      await reading.release();
      await writing.release();
    }
  });

  it('rejects accidental permission reads outside a transaction', async () => {
    await expect(reader.readForAccount(dataSource.manager, randomUUID()))
      .rejects.toThrow('Permission resolution requires an active transaction.');
  });

  it('rejects suspended accounts and missing accounts', async () => {
    const id = await account('MODERATOR');
    await dataSource.query("UPDATE identity.users SET account_status = 'SUSPENDED' WHERE id = $1", [id]);
    for (const target of [id, randomUUID()]) {
      await expect(new TypeOrmUnitOfWork(dataSource).execute(
        (manager) => reader.readForAccount(manager, target),
      )).rejects.toMatchObject({ code: 'IDENTITY_ACCOUNT_NOT_ACTIVE' });
    }
  });
});
