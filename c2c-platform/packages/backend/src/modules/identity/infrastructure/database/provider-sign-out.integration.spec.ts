import { randomBytes, randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { CreateUserSession } from './create-user-session';
import { LocalTokenCipher } from '../crypto/local-token-cipher';
import { StoreLoginAttempt } from './store-login-attempt';
import { ConsumeLoginAttempt } from './consume-login-attempt';

describe('Provider sign-out persistence and login fence', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
  });
  afterAll(async () => { await dispose(); });
  it('creates durable provider sign-out storage', async () => {
    const [row] = await db.query(`SELECT to_regclass('identity.provider_sign_out_operations')::text AS name`);
    expect(row.name).toBe('identity.provider_sign_out_operations');
  });
  it.each(['PENDING', 'IN_PROGRESS', 'REVIEW_REQUIRED'])('blocks a new session while global sign-out is %s', async status => {
    const userId = randomUUID();
    await db.query('INSERT INTO identity.users (id) VALUES ($1)', [userId]);
    const creator = new CreateUserSession(new TypeOrmUnitOfWork(db),
      new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local'));
    await creator.execute(userId, Buffer.from('fixture'), new Date(Date.now() + 86400000));
    const [{ id }] = await db.query('SELECT id FROM identity.sessions WHERE user_id = $1', [userId]);
    await db.query(`INSERT INTO identity.provider_sign_out_operations
      (id, user_id, request_session_id, scope, status, lease_token, lease_until)
      VALUES ($1, $2, $3, 'ALL', $4, $5, $6)`,
    [randomUUID(), userId, id, status, status === 'IN_PROGRESS' ? randomUUID() : null,
      status === 'IN_PROGRESS' ? new Date(Date.now() + 60000) : null]);
    await expect(creator.execute(userId, Buffer.from('fixture'), new Date(Date.now() + 86400000)))
      .rejects.toMatchObject({ code: 'SESSION_SIGN_OUT_IN_PROGRESS' });
    expect(await db.query('SELECT count(*)::int AS count FROM identity.sessions WHERE user_id = $1', [userId]))
      .toEqual([{ count: 1 }]);
  });
  it('requires a fresh trusted attempt after the global completion fence', async () => {
    const userId = randomUUID();
    await db.query('INSERT INTO identity.users (id) VALUES ($1)', [userId]);
    const uow = new TypeOrmUnitOfWork(db);
    const cipher = new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local');
    const creator = new CreateUserSession(uow, cipher);
    await creator.execute(userId, Buffer.from('fixture'), new Date(Date.now() + 86400000));
    const [{ id: sessionId }] = await db.query('SELECT id FROM identity.sessions WHERE user_id = $1', [userId]);
    const trustedAttempt = async () => {
      const binding = randomBytes(32).toString('base64url');
      const attempt = await new StoreLoginAttempt(uow, cipher).execute(binding);
      const consumed = await new ConsumeLoginAttempt(uow).execute(attempt.state, binding);
      if (!consumed) throw new Error('Trusted attempt fixture was not consumed.');
      return consumed.attemptId;
    };
    const oldAttemptId = await trustedAttempt();
    await db.query(`INSERT INTO identity.provider_sign_out_operations
      (id, user_id, request_session_id, scope, status, completed_at)
      VALUES ($1, $2, $3, 'ALL', 'COMPLETED', clock_timestamp())`, [randomUUID(), userId, sessionId]);
    await expect(creator.execute(userId, Buffer.from('fixture'), new Date(Date.now() + 86400000), undefined, oldAttemptId))
      .rejects.toMatchObject({ code: 'INVALID_LOGIN_ATTEMPT' });
    const freshAttemptId = await trustedAttempt();
    await expect(creator.execute(userId, Buffer.from('fixture'), new Date(Date.now() + 86400000), undefined, freshAttemptId))
      .resolves.toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await db.query('SELECT count(*)::int AS count FROM identity.sessions WHERE user_id = $1', [userId]))
      .toEqual([{ count: 2 }]);
  });
  it('does not block new login for a current-session provider revocation', async () => {
    const userId = randomUUID();
    await db.query('INSERT INTO identity.users (id) VALUES ($1)', [userId]);
    const creator = new CreateUserSession(new TypeOrmUnitOfWork(db),
      new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local'));
    await creator.execute(userId, Buffer.from('fixture'), new Date(Date.now() + 86400000));
    const [{ id }] = await db.query('SELECT id FROM identity.sessions WHERE user_id = $1', [userId]);
    await db.query(`INSERT INTO identity.provider_sign_out_operations
      (id, user_id, request_session_id, scope, status) VALUES ($1, $2, $3, 'CURRENT', 'PENDING')`,
    [randomUUID(), userId, id]);
    await expect(creator.execute(userId, Buffer.from('fixture'), new Date(Date.now() + 86400000)))
      .resolves.toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
  it('protects operation ownership and only one unresolved global operation per user', async () => {
    const userId = randomUUID();
    const otherUserId = randomUUID();
    await db.query('INSERT INTO identity.users (id) VALUES ($1), ($2)', [userId, otherUserId]);
    const creator = new CreateUserSession(new TypeOrmUnitOfWork(db),
      new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local'));
    await creator.execute(userId, Buffer.from('fixture'), new Date(Date.now() + 86400000));
    await creator.execute(userId, Buffer.from('fixture'), new Date(Date.now() + 86400000));
    const sessions = await db.query('SELECT id FROM identity.sessions WHERE user_id = $1 ORDER BY id', [userId]);
    const insert = (owner: string, sessionId: string) => db.query(`INSERT INTO identity.provider_sign_out_operations
      (id, user_id, request_session_id, scope, status) VALUES ($1, $2, $3, 'ALL', 'PENDING')`,
    [randomUUID(), owner, sessionId]);
    await expect(insert(otherUserId, sessions[0].id)).rejects.toMatchObject({ code: '23503' });
    await insert(userId, sessions[0].id);
    await expect(insert(userId, sessions[1].id)).rejects.toMatchObject({ code: '23505' });
  });
});
