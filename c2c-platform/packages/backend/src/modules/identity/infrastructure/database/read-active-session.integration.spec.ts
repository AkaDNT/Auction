import { randomBytes, randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { LocalTokenCipher } from '../crypto/local-token-cipher';
import { CreateUserSession } from './create-user-session';
import { ReadActiveSession } from './read-active-session';
import { RevokeUserSessions } from './revoke-user-sessions';
import { RecordSessionActivity } from './record-session-activity';
import { VerifySessionMutation } from './verify-session-mutation';
import { InvalidateEmailVerification } from './invalidate-email-verification';

describe('Active session authoritative reads', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  let reader: ReadActiveSession;
  let creator: CreateUserSession;
  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
    const uow = new TypeOrmUnitOfWork(db);
    reader = new ReadActiveSession(uow);
    creator = new CreateUserSession(uow,
      new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local'));
  });
  afterAll(async () => { await dispose(); });
  it('checks mutation CSRF against the authoritative session hash', async () => {
    const userId = randomUUID();
    await db.query('INSERT INTO identity.users (id) VALUES ($1)', [userId]);
    const csrf = randomBytes(32).toString('base64url');
    const credential = await creator.execute(userId, Buffer.from('fixture'),
      new Date(Date.now() + 86400000), undefined, undefined, csrf);
    const verifier = new VerifySessionMutation(new TypeOrmUnitOfWork(db), 'http://localhost:3000');
    await expect(verifier.execute(credential, 'http://localhost:3000', csrf)).resolves.toBeUndefined();
    await expect(verifier.execute(credential, 'http://attacker.test', csrf)).rejects.toThrow('CSRF verification failed.');
    await expect(verifier.execute(credential, 'http://localhost:3000', 'wrong')).rejects.toThrow('CSRF verification failed.');
    await new RevokeUserSessions(new TypeOrmUnitOfWork(db)).execute(userId);
    await expect(verifier.execute(credential, 'http://localhost:3000', csrf)).rejects.toMatchObject({ code: 'INVALID_SESSION' });
  });
  async function fixture() {
    const userId = randomUUID();
    await db.query('INSERT INTO identity.users (id) VALUES ($1)', [userId]);
    const credential = await creator.execute(userId, Buffer.from('fixture'), new Date(Date.now() + 86400000));
    return { userId, credential };
  }
  it('returns session identity without extending activity on a read', async () => {
    const { userId, credential } = await fixture();
    const before = await db.query('SELECT last_activity_at, idle_expires_at FROM identity.sessions WHERE user_id = $1', [userId]);
    const session = await reader.execute(credential);
    expect(session.userId).toBe(userId);
    expect(session.expiresAt).toBeInstanceOf(Date);
    expect(session).toMatchObject({ absoluteExpiresAt: expect.any(Date) });
    expect(await db.query('SELECT last_activity_at, idle_expires_at FROM identity.sessions WHERE user_id = $1', [userId])).toEqual(before);
  });
  it.each(['revoked', 'expired', 'suspended'])('rejects a %s session/account', async (state) => {
    const { userId, credential } = await fixture();
    if (state === 'revoked') await db.query('UPDATE identity.sessions SET revoked_at = clock_timestamp() WHERE user_id = $1', [userId]);
    if (state === 'suspended') await db.query("UPDATE identity.users SET account_status = 'SUSPENDED' WHERE id = $1", [userId]);
    if (state === 'expired') await db.query(`UPDATE identity.sessions SET
      created_at = clock_timestamp() - interval '2 hours',
      last_activity_at = clock_timestamp() - interval '2 hours',
      idle_expires_at = clock_timestamp() - interval '1 hour'
      WHERE user_id = $1`, [userId]);
    await expect(reader.execute(credential)).rejects.toMatchObject({ code: 'INVALID_SESSION' });
  });
  it('rejects an unknown credential', async () => {
    await expect(reader.execute('unknown')).rejects.toMatchObject({ code: 'INVALID_SESSION' });
  });
  it('revokes committed sessions while permitting a genuinely later login', async () => {
    const { userId, credential } = await fixture();
    await new RevokeUserSessions(new TypeOrmUnitOfWork(db)).execute(userId);
    await expect(reader.execute(credential)).rejects.toMatchObject({ code: 'INVALID_SESSION' });
    const later = await creator.execute(userId, Buffer.from('fixture'), new Date(Date.now() + 86400000));
    expect((await reader.execute(later)).userId).toBe(userId);
  });
  it('keeps the revocation timestamp valid when the database clock is behind session creation time', async () => {
    const { userId, credential } = await fixture();
    await db.query(`WITH future AS (
      SELECT clock_timestamp() + interval '1 second' AS created_at
    )
    UPDATE identity.sessions AS session SET
      created_at = future.created_at,
      last_activity_at = future.created_at,
      idle_expires_at = future.created_at + interval '12 hours',
      absolute_expires_at = future.created_at + interval '2 days'
    FROM future WHERE session.user_id = $1`, [userId]);

    await expect(new RevokeUserSessions(new TypeOrmUnitOfWork(db)).execute(userId)).resolves.toBeUndefined();
    const [session] = await db.query(`SELECT revoked_at >= created_at AS valid
      FROM identity.sessions WHERE user_id = $1`, [userId]);
    expect(session.valid).toBe(true);
    await expect(reader.execute(credential)).rejects.toMatchObject({ code: 'INVALID_SESSION' });
  });
  it('invalidates email and revokes sessions without violating the creation-time constraint', async () => {
    const { userId } = await fixture();
    await db.query('UPDATE identity.users SET email_verified = true WHERE id = $1', [userId]);
    await db.query(`WITH future AS (
      SELECT clock_timestamp() + interval '1 second' AS created_at
    )
    UPDATE identity.sessions AS session SET
      created_at = future.created_at,
      last_activity_at = future.created_at,
      idle_expires_at = future.created_at + interval '12 hours',
      absolute_expires_at = future.created_at + interval '2 days'
    FROM future WHERE session.user_id = $1`, [userId]);

    await expect(new InvalidateEmailVerification(new TypeOrmUnitOfWork(db)).execute(userId))
      .resolves.toBeUndefined();
    const [state] = await db.query(`SELECT user_record.email_verified,
      session.revoked_at >= session.created_at AS valid_revocation,
      session.revoked_at IS NOT NULL AS revoked
      FROM identity.users user_record JOIN identity.sessions session ON session.user_id = user_record.id
      WHERE user_record.id = $1`, [userId]);
    expect(state).toEqual({ email_verified: false, valid_revocation: true, revoked: true });
  });
  it('coalesces recent user activity but records explicit continue immediately', async () => {
    const { userId, credential } = await fixture();
    const activity = new RecordSessionActivity(new TypeOrmUnitOfWork(db));
    const before = await db.query('SELECT last_activity_at FROM identity.sessions WHERE user_id = $1', [userId]);
    await activity.execute(credential, 'USER_ACTION');
    expect(await db.query('SELECT last_activity_at FROM identity.sessions WHERE user_id = $1', [userId])).toEqual(before);
    await db.query(`UPDATE identity.sessions SET created_at = created_at - interval '10 minutes',
      last_activity_at = last_activity_at - interval '1 minute' WHERE user_id = $1`, [userId]);
    const [previous] = await db.query('SELECT last_activity_at FROM identity.sessions WHERE user_id = $1', [userId]);
    await activity.execute(credential, 'CONTINUE');
    const [next] = await db.query('SELECT last_activity_at FROM identity.sessions WHERE user_id = $1', [userId]);
    expect(next.last_activity_at.getTime()).toBeGreaterThan(previous.last_activity_at.getTime());
  });
  it('does not resurrect a revoked session through continue', async () => {
    const { userId, credential } = await fixture();
    await new RevokeUserSessions(new TypeOrmUnitOfWork(db)).execute(userId);
    await expect(new RecordSessionActivity(new TypeOrmUnitOfWork(db)).execute(credential, 'CONTINUE'))
      .rejects.toMatchObject({ code: 'INVALID_SESSION' });
  });
  it('records user activity after the coalesce window and caps idle at absolute expiry', async () => {
    const { userId, credential } = await fixture();
    await db.query(`UPDATE identity.sessions SET
      created_at = clock_timestamp() - interval '1 hour',
      last_activity_at = clock_timestamp() - interval '10 minutes',
      absolute_expires_at = clock_timestamp() + interval '1 hour',
      idle_expires_at = clock_timestamp() + interval '30 minutes'
      WHERE user_id = $1`, [userId]);
    await new RecordSessionActivity(new TypeOrmUnitOfWork(db)).execute(credential, 'USER_ACTION');
    const [row] = await db.query(`SELECT idle_expires_at = absolute_expires_at AS capped,
      last_activity_at > clock_timestamp() - interval '1 minute' AS recent
      FROM identity.sessions WHERE user_id = $1`, [userId]);
    expect(row).toEqual({ capped: true, recent: true });
  });
  it('does not revive an expired session or alter its activity', async () => {
    const { userId, credential } = await fixture();
    await db.query(`UPDATE identity.sessions SET
      created_at = clock_timestamp() - interval '2 hours',
      last_activity_at = clock_timestamp() - interval '2 hours',
      idle_expires_at = clock_timestamp() - interval '1 hour' WHERE user_id = $1`, [userId]);
    const before = await db.query('SELECT last_activity_at, idle_expires_at FROM identity.sessions WHERE user_id = $1', [userId]);
    await expect(new RecordSessionActivity(new TypeOrmUnitOfWork(db)).execute(credential, 'CONTINUE'))
      .rejects.toMatchObject({ code: 'INVALID_SESSION' });
    expect(await db.query('SELECT last_activity_at, idle_expires_at FROM identity.sessions WHERE user_id = $1', [userId])).toEqual(before);
  });
});
