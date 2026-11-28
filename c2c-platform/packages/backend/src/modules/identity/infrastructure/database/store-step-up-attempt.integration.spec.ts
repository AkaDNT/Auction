import { randomBytes } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { LocalTokenCipher } from '../crypto/local-token-cipher';
import { CreateUserSession } from './create-user-session';
import { ConsumeLoginAttempt } from './consume-login-attempt';
import { StoreStepUpAttempt } from './store-step-up-attempt';
import { ConsumeStepUpAttempt } from './consume-step-up-attempt';

describe('Session-bound step-up attempt persistence', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  let store: StoreStepUpAttempt;
  let creator: CreateUserSession;
  const origin = 'http://localhost:3000';
  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
    const uow = new TypeOrmUnitOfWork(db);
    const cipher = new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local');
    creator = new CreateUserSession(uow, cipher);
    store = new StoreStepUpAttempt(uow, cipher, origin);
  });
  afterAll(async () => { await dispose(); });
  async function session() {
    const [{ id }] = await db.query('INSERT INTO identity.users (id) VALUES (gen_random_uuid()) RETURNING id');
    const csrf = randomBytes(32).toString('base64url');
    const credential = await creator.execute(id, Buffer.from('fixture'), new Date(Date.now() + 86400000), undefined, undefined, csrf);
    return { csrf, credential };
  }
  it('binds a new encrypted attempt to the authenticated session and excludes it from ordinary login consumption', async () => {
    const s = await session();
    const binding = randomBytes(32).toString('base64url');
    const attempt = await store.execute(s.credential, origin, s.csrf, binding);
    expect(attempt.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await db.query(`SELECT count(*)::int AS count FROM identity.step_up_attempts b
      JOIN identity.login_attempts a ON a.id = b.attempt_id WHERE a.consumed_at IS NULL`)).toEqual([{ count: 1 }]);
    expect(await new ConsumeLoginAttempt(new TypeOrmUnitOfWork(db)).execute(attempt.state, binding)).toBeNull();
  });
  it('rejects cross-origin and mismatched CSRF before storing an attempt', async () => {
    const s = await session();
    const binding = randomBytes(32).toString('base64url');
    await expect(store.execute(s.credential, 'https://attacker.test', s.csrf, binding))
      .rejects.toMatchObject({ code: 'INVALID_SESSION_CSRF' });
    await expect(store.execute(s.credential, origin, randomBytes(32).toString('base64url'), binding))
      .rejects.toMatchObject({ code: 'INVALID_SESSION_CSRF' });
  });
  it('rejects a revoked session without extending it', async () => {
    const s = await session();
    await db.query('UPDATE identity.sessions SET revoked_at = clock_timestamp() WHERE credential_hash = encode(sha256($1::bytea),\'hex\')', [Buffer.from(s.credential)]);
    await expect(store.execute(s.credential, origin, s.csrf, randomBytes(32).toString('base64url')))
      .rejects.toMatchObject({ code: 'INVALID_SESSION' });
  });
  it('consumes once under concurrent callbacks only for the same bound session and browser binding', async () => {
    const s = await session();
    const other = await session();
    const binding = randomBytes(32).toString('base64url');
    const attempt = await store.execute(s.credential, origin, s.csrf, binding);
    const consumer = new ConsumeStepUpAttempt(new TypeOrmUnitOfWork(db));
    expect(await consumer.execute(attempt.state, binding, other.credential)).toBeNull();
    expect(await consumer.execute(attempt.state, randomBytes(32).toString('base64url'), s.credential)).toBeNull();
    const results = await Promise.all(Array.from({ length: 4 }, () => consumer.execute(attempt.state, binding, s.credential)));
    const consumed = results.filter(result => result !== null);
    expect(consumed).toHaveLength(1);
    expect(consumed[0]).toMatchObject({ attemptId: expect.any(String), sessionId: expect.any(String),
      userId: expect.any(String), ciphertext: expect.any(Buffer), keyVersion: 1 });
    expect(await consumer.execute(attempt.state, binding, s.credential)).toBeNull();
  });
});
