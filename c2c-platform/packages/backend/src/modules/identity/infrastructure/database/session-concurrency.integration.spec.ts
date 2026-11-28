import { randomBytes, randomUUID } from 'node:crypto';
import type { DataSource, EntityManager } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { LocalTokenCipher } from '../crypto/local-token-cipher';
import { CreateUserSession } from './create-user-session';
import { RevokeUserSessions } from './revoke-user-sessions';
import { ReadActiveSession } from './read-active-session';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

// Executes real production transactions; only pauses after the use case's SQL and before commit.
class CommitBarrierUnitOfWork extends TypeOrmUnitOfWork {
  readonly reached = gate();
  readonly proceed = gate();
  override execute<T>(work: (manager: EntityManager) => Promise<T>): Promise<T> {
    return super.execute(async (manager) => {
      const result = await work(manager);
      this.reached.release();
      await this.proceed.promise;
      return result;
    });
  }
}

describe('Session creation and logout-all transaction fence', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  const cipher = new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local');
  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
  });
  afterAll(async () => { await dispose(); });

  async function user() {
    const id = randomUUID();
    await db.query('INSERT INTO identity.users (id) VALUES ($1)', [id]);
    return id;
  }

  async function waitForBlockedTransaction() {
    for (let attempt = 0; attempt < 100; attempt++) {
      const [{ blocked }] = await db.query(`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
        AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()
      ) AS blocked`);
      if (blocked) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Expected competing production transaction to block on the account lock.');
  }

  it('revokes a login committed before the logout-all fence', async () => {
    const id = await user();
    const barrier = new CommitBarrierUnitOfWork(db);
    const login = new CreateUserSession(barrier, cipher).execute(id, Buffer.from('fixture'), new Date(Date.now() + 86400000));
    await barrier.reached.promise;
    const logout = new RevokeUserSessions(new TypeOrmUnitOfWork(db)).execute(id);
    try { await waitForBlockedTransaction(); } finally { barrier.proceed.release(); }
    const credential = await login;
    await logout;
    await expect(new ReadActiveSession(new TypeOrmUnitOfWork(db)).execute(credential))
      .rejects.toMatchObject({ code: 'INVALID_SESSION' });
  });

  it('allows a login acquiring the account lock after logout-all commits', async () => {
    const id = await user();
    const barrier = new CommitBarrierUnitOfWork(db);
    const logout = new RevokeUserSessions(barrier).execute(id);
    await barrier.reached.promise;
    const login = new CreateUserSession(new TypeOrmUnitOfWork(db), cipher)
      .execute(id, Buffer.from('fixture'), new Date(Date.now() + 86400000));
    try { await waitForBlockedTransaction(); } finally { barrier.proceed.release(); }
    await logout;
    const credential = await login;
    expect((await new ReadActiveSession(new TypeOrmUnitOfWork(db)).execute(credential)).userId).toBe(id);
  });
});
