import { randomBytes } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { CreateUserSession } from './create-user-session';
import { LocalTokenCipher } from '../crypto/local-token-cipher';
import { RequestProviderSignOut } from './request-provider-sign-out';
import { ProviderSignOutDelivery } from './provider-sign-out-delivery';

describe('Atomic provider sign-out request', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  let creator: CreateUserSession;
  let request: RequestProviderSignOut;
  const origin = 'http://localhost:3000';
  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
    const uow = new TypeOrmUnitOfWork(db);
    creator = new CreateUserSession(uow, new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local'));
    request = new RequestProviderSignOut(uow, origin);
  });
  afterAll(async () => { await dispose(); });
  async function fixture() {
    const [{ id: userId }] = await db.query('INSERT INTO identity.users (id) VALUES (gen_random_uuid()) RETURNING id');
    const csrf = randomBytes(32).toString('base64url');
    const credential = await creator.execute(userId, Buffer.from('provider fixture'), new Date(Date.now() + 86400000), undefined, undefined, csrf);
    const otherCredential = await creator.execute(userId, Buffer.from('provider fixture'), new Date(Date.now() + 86400000), undefined, undefined, csrf);
    return { userId, csrf, credential, otherCredential };
  }
  it('revokes every account session and persists exactly one global operation; replay is stable', async () => {
    const f = await fixture();
    const result = await request.execute(f.credential, origin, f.csrf, 'ALL');
    expect(result).toMatchObject({ status: 'PENDING' });
    expect(await request.execute(f.credential, origin, f.csrf, 'ALL')).toEqual(result);
    expect(await db.query('SELECT revoked_at IS NOT NULL AS revoked, version FROM identity.sessions WHERE user_id = $1', [f.userId]))
      .toEqual([{ revoked: true, version: '2' }, { revoked: true, version: '2' }]);
    expect(await db.query('SELECT count(*)::int AS count FROM identity.provider_sign_out_operations WHERE user_id = $1', [f.userId]))
      .toEqual([{ count: 1 }]);
    await expect(creator.execute(f.userId, Buffer.from('fixture'), new Date(Date.now() + 86400000)))
      .rejects.toMatchObject({ code: 'SESSION_SIGN_OUT_IN_PROGRESS' });
  });
  it('current logout preserves the other session and replay cannot revoke a later login', async () => {
    const f = await fixture();
    const result = await request.execute(f.credential, origin, f.csrf, 'CURRENT');
    const later = await creator.execute(f.userId, Buffer.from('fixture'), new Date(Date.now() + 86400000));
    expect(await request.execute(f.credential, origin, f.csrf, 'CURRENT')).toEqual(result);
    expect(await db.query('SELECT count(*)::int AS count FROM identity.sessions WHERE user_id = $1 AND revoked_at IS NULL', [f.userId]))
      .toEqual([{ count: 2 }]);
    expect(later).not.toEqual(f.otherCredential);
  });
  it('keeps the revocation timestamp valid when the database wall clock moves behind session creation', async () => {
    const f = await fixture();
    await db.query(`UPDATE identity.sessions
      SET created_at = clock_timestamp() + interval '1 second',
          last_activity_at = clock_timestamp() + interval '1 second',
          idle_expires_at = clock_timestamp() + interval '1 hour',
          absolute_expires_at = clock_timestamp() + interval '1 day'
      WHERE user_id = $1`, [f.userId]);

    await expect(request.execute(f.credential, origin, f.csrf, 'CURRENT'))
      .resolves.toMatchObject({ status: 'PENDING' });
    expect(await db.query(`SELECT revoked_at >= created_at AS valid
      FROM identity.sessions WHERE user_id = $1 AND revoked_at IS NOT NULL`, [f.userId]))
      .toEqual([{ valid: true }]);
  });
  it('rejects cross-origin and mismatched CSRF without creating an operation or revoking sessions', async () => {
    const f = await fixture();
    await expect(request.execute(f.credential, 'http://attacker.test', f.csrf, 'ALL'))
      .rejects.toMatchObject({ code: 'INVALID_SESSION_CSRF' });
    await expect(request.execute(f.credential, origin, randomBytes(32).toString('base64url'), 'ALL'))
      .rejects.toMatchObject({ code: 'INVALID_SESSION_CSRF' });
    expect(await db.query('SELECT count(*)::int AS count FROM identity.provider_sign_out_operations WHERE user_id = $1', [f.userId]))
      .toEqual([{ count: 0 }]);
    expect(await db.query('SELECT count(*)::int AS count FROM identity.sessions WHERE user_id = $1 AND revoked_at IS NULL', [f.userId]))
      .toEqual([{ count: 2 }]);
  });
  it('rolls session revocation back if durable operation persistence fails', async () => {
    const f = await fixture();
    await db.query(`CREATE FUNCTION identity.reject_sign_out_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture operation storage unavailable'; END $$`);
    await db.query(`CREATE TRIGGER reject_sign_out_fixture BEFORE INSERT ON identity.provider_sign_out_operations
      FOR EACH ROW EXECUTE FUNCTION identity.reject_sign_out_fixture()`);
    try {
      await expect(request.execute(f.credential, origin, f.csrf, 'ALL')).rejects.toThrow('fixture operation storage unavailable');
      expect(await db.query('SELECT count(*)::int AS count FROM identity.sessions WHERE user_id = $1 AND revoked_at IS NULL', [f.userId]))
        .toEqual([{ count: 2 }]);
    } finally {
      await db.query('DROP TRIGGER reject_sign_out_fixture ON identity.provider_sign_out_operations');
      await db.query('DROP FUNCTION identity.reject_sign_out_fixture()');
    }
  });
  it('serializes simultaneous retries and never escalates a revoked current session to global logout', async () => {
    const f = await fixture();
    const results = await Promise.all(Array.from({ length: 5 }, () =>
      request.execute(f.credential, origin, f.csrf, 'CURRENT')));
    expect(new Set(results.map(result => result.operationId)).size).toBe(1);
    await expect(request.execute(f.credential, origin, f.csrf, 'ALL'))
      .rejects.toMatchObject({ code: 'INVALID_SESSION' });
    expect(await db.query('SELECT count(*)::int AS count FROM identity.sessions WHERE user_id = $1 AND revoked_at IS NULL', [f.userId]))
      .toEqual([{ count: 1 }]);
  });
  it('does not authorize a new operation from an expired session', async () => {
    const f = await fixture();
    await db.query(`UPDATE identity.sessions SET idle_expires_at = created_at + interval '1 microsecond' WHERE user_id = $1`, [f.userId]);
    await expect(request.execute(f.credential, origin, f.csrf, 'ALL'))
      .rejects.toMatchObject({ code: 'INVALID_SESSION' });
    expect(await db.query('SELECT count(*)::int AS count FROM identity.provider_sign_out_operations WHERE user_id = $1', [f.userId]))
      .toEqual([{ count: 0 }]);
  });
  it('claims a pending operation once and only its lease can complete it', async () => {
    const f = await fixture();
    const operation = await request.execute(f.credential, origin, f.csrf, 'ALL');
    const delivery = new ProviderSignOutDelivery(new TypeOrmUnitOfWork(db));
    const claims = await Promise.all(Array.from({ length: 4 }, () => delivery.claim(operation.operationId)));
    const won = claims.filter(item => item !== null);
    expect(won).toHaveLength(1);
    const lease = won[0]!;
    expect(lease).toMatchObject({ operationId: operation.operationId, userId: f.userId, scope: 'ALL' });
    expect(await delivery.finish(operation.operationId, '00000000-0000-4000-8000-000000000000', 'SUCCEEDED')).toBe(false);
    expect(await delivery.finish(operation.operationId, lease.leaseToken, 'SUCCEEDED')).toBe(true);
    expect(await delivery.claim(operation.operationId)).toBeNull();
    expect(await delivery.finish(operation.operationId, lease.leaseToken, 'UNKNOWN')).toBe(false);
    expect(await db.query(`SELECT status, completed_at IS NOT NULL AS completed, attempt_count,
      lease_token IS NULL AS released FROM identity.provider_sign_out_operations WHERE id = $1`, [operation.operationId]))
      .toEqual([{ status: 'COMPLETED', completed: true, attempt_count: 1, released: true }]);
  });
  it.each(['UNKNOWN', 'EXPIRED'] as const)('keeps login blocked after an %s delivery, without reclaiming or late completion', async outcome => {
    const f = await fixture();
    const operation = await request.execute(f.credential, origin, f.csrf, 'ALL');
    const delivery = new ProviderSignOutDelivery(new TypeOrmUnitOfWork(db));
    const lease = await delivery.claim(operation.operationId);
    expect(lease).not.toBeNull();
    if (!lease) throw new Error('Expected delivery lease.');
    if (outcome === 'EXPIRED') {
      await db.query(`UPDATE identity.provider_sign_out_operations SET lease_until = clock_timestamp() - interval '1 second' WHERE id = $1`, [operation.operationId]);
      expect(await delivery.claim(operation.operationId)).toBeNull();
      expect(await delivery.finish(operation.operationId, lease.leaseToken, 'SUCCEEDED')).toBe(false);
    } else {
      expect(await delivery.finish(operation.operationId, lease.leaseToken, 'UNKNOWN')).toBe(true);
    }
    expect(await delivery.claim(operation.operationId)).toBeNull();
    expect(await db.query('SELECT status, attempt_count FROM identity.provider_sign_out_operations WHERE id = $1', [operation.operationId]))
      .toEqual([{ status: 'REVIEW_REQUIRED', attempt_count: 1 }]);
    await expect(creator.execute(f.userId, Buffer.from('fixture'), new Date(Date.now() + 86400000)))
      .rejects.toMatchObject({ code: 'SESSION_SIGN_OUT_IN_PROGRESS' });
  });
});
