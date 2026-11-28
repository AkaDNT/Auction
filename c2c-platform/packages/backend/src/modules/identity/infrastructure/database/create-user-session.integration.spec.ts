import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { LocalTokenCipher } from '../crypto/local-token-cipher';
import { CreateUserSession } from './create-user-session';

describe('User session persistence with real cipher and UoW', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
  });
  afterAll(async () => { await dispose(); });
  it('creates at most one session for concurrent retries of one login attempt', async () => {
    const userId = randomUUID();
    const attemptId = randomUUID();
    await db.query('INSERT INTO identity.users (id) VALUES ($1)', [userId]);
    await db.query(`INSERT INTO identity.login_attempts
      (id, state_hash, binding_hash, encrypted_payload, key_version, consumed_at)
      VALUES ($1, $2, $3, $4, 1, clock_timestamp())`,
    [attemptId, 'a'.repeat(64), 'b'.repeat(64), Buffer.from('fixture')]);
    const creator = new CreateUserSession(new TypeOrmUnitOfWork(db),
      new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local'));
    const results = await Promise.allSettled([1, 2].map(() => creator.execute(userId,
      Buffer.from('fixture'), new Date(Date.now() + 86400000), undefined, attemptId)));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(await db.query('SELECT count(*)::int AS count FROM identity.sessions WHERE user_id = $1', [userId]))
      .toEqual([{ count: 1 }]);
  });
  it('persists only credential hash and authenticated token ciphertext with approved TTL', async () => {
    const userId = randomUUID();
    await db.query('INSERT INTO identity.users (id) VALUES ($1)', [userId]);
    const cipher = new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local');
    const tokens = Buffer.from('fixture-provider-token-bundle');
    const accessExpiry = new Date(Date.now() + 900000);
    const csrf = randomBytes(32).toString('base64url');
    const credential = await new CreateUserSession(new TypeOrmUnitOfWork(db), cipher)
      .execute(userId, tokens, new Date(Date.now() + 8 * 86400000), accessExpiry, undefined, csrf);
    const [row] = await db.query(`SELECT s.*, t.encrypted_token_bundle, t.key_version, t.access_expires_at, t.refresh_expires_at,
      extract(epoch FROM absolute_expires_at - created_at)::int AS absolute_seconds,
      extract(epoch FROM idle_expires_at - created_at)::int AS idle_seconds
      FROM identity.sessions s JOIN identity.session_provider_tokens t ON t.session_id = s.id
      WHERE s.user_id = $1`, [userId]);
    expect(row.credential_hash).toBe(createHash('sha256').update(credential).digest('hex'));
    expect(row.credential_hash).not.toBe(credential);
    expect(row.session_kind).toBe('USER');
    expect(row.csrf_token_hash).toBe(createHash('sha256').update(csrf).digest('hex'));
    expect(row.access_expires_at).toEqual(accessExpiry);
    expect(row.refresh_expires_at).toBeInstanceOf(Date);
    expect(row.absolute_seconds).toBe(7 * 86400);
    expect(row.idle_seconds).toBe(12 * 3600);
    expect(row.encrypted_token_bundle.includes(tokens)).toBe(false);
    expect(await cipher.decrypt({ ciphertext: row.encrypted_token_bundle, keyVersion: row.key_version },
      { userId, sessionId: row.id })).toEqual(tokens);
  });
});
