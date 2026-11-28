import { randomBytes, randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { GrantSandboxModerator, SANDBOX_MODERATOR_GRANT_CONFIRMATION } from '../../application/use-cases/grant-sandbox-moderator';
import { PostgresSandboxModeratorGrant } from './postgres-sandbox-moderator-grant';

describe('Sandbox moderator grant production database workflow', () => {
  let db: DataSource;
  let dispose: (() => Promise<void>) | undefined;
  const fixtureUserIds: string[] = [];
  const provider = 'https://issuer.example.test/pool';
  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
  });
  afterAll(async () => { await dispose?.(); });
  afterEach(async () => {
    if (fixtureUserIds.length === 0) return;
    await db.query('DELETE FROM integration.audit_logs WHERE resource_id = ANY($1::uuid[])', [fixtureUserIds]);
    await db.query('DELETE FROM identity.sessions WHERE user_id = ANY($1::uuid[])', [fixtureUserIds]);
    await db.query('DELETE FROM identity.role_grants WHERE user_id = ANY($1::uuid[])', [fixtureUserIds]);
    await db.query('DELETE FROM identity.user_identities WHERE user_id = ANY($1::uuid[])', [fixtureUserIds]);
    await db.query('DELETE FROM identity.users WHERE id = ANY($1::uuid[])', [fixtureUserIds]);
    fixtureUserIds.length = 0;
  });

  async function createActiveIdentity(subject = randomUUID()) {
    const userId = randomUUID();
    const sessionId = randomUUID();
    const now = new Date();
    await db.query('INSERT INTO identity.users (id, email_verified) VALUES ($1, true)', [userId]);
    fixtureUserIds.push(userId);
    await db.query(`INSERT INTO identity.user_identities (id, user_id, provider, provider_subject)
      VALUES ($1, $2, $3, $4)`, [randomUUID(), userId, provider, subject]);
    await db.query('INSERT INTO identity.role_grants (user_id, role_code) VALUES ($1, \'USER\')', [userId]);
    await db.query(`INSERT INTO identity.sessions
      (id, user_id, credential_hash, session_kind, created_at, absolute_expires_at, idle_expires_at, last_activity_at)
      VALUES ($1, $2, $3, 'USER', clock_timestamp(), $4, $5, clock_timestamp())`, [sessionId, userId,
      randomBytes(32).toString('hex'), new Date(now.getTime() + 60 * 60_000),
      new Date(now.getTime() + 30 * 60_000)]);
    return { userId, sessionId, subject };
  }

  function command() {
    return new GrantSandboxModerator(new PostgresSandboxModeratorGrant(new TypeOrmUnitOfWork(db)));
  }

  function request(operationId = randomUUID()) {
    return {
      operationId, provider, operatorReference: 'owner-approved-T04-sandbox-test',
      reason: 'Enable least-privilege Cognito step-up verification for the approved sandbox test account.',
      confirmation: SANDBOX_MODERATOR_GRANT_CONFIRMATION,
    };
  }

  it('grants only MODERATOR to the sole active verified Cognito identity and audits atomically', async () => {
    const target = await createActiveIdentity();
    const grantRequest = request();

    await expect(Promise.all([
      command().execute(grantRequest),
      command().execute(grantRequest),
    ])).resolves.toEqual(['GRANTED', 'GRANTED']);
    expect(await db.query('SELECT role_code FROM identity.role_grants WHERE user_id = $1 ORDER BY role_code',
      [target.userId])).toEqual([{ role_code: 'MODERATOR' }, { role_code: 'USER' }]);
    expect(await db.query(`SELECT p.permission_code FROM identity.role_grants g
      JOIN identity.role_permissions p ON p.role_code = g.role_code
      WHERE g.user_id = $1 ORDER BY p.permission_code`, [target.userId]))
      .toEqual([
        { permission_code: 'listing.review' },
        { permission_code: 'seller.review' },
      ]);
    expect(await db.query(`SELECT action, resource_id, reason, after_data->>'role' AS role
      FROM integration.audit_logs WHERE action = 'identity.role.granted'`))
      .toEqual([{
        action: 'identity.role.granted', resource_id: target.userId,
        reason: grantRequest.reason, role: 'MODERATOR',
      }]);
    await expect(command().execute({ ...grantRequest, reason: 'Different operator intent.' }))
      .rejects.toThrow('Sandbox moderator grant idempotency key conflicts with a different request.');
    expect(await db.query("SELECT count(*)::int AS count FROM integration.audit_logs WHERE action = 'identity.role.granted'"))
      .toEqual([{ count: 1 }]);
    expect(await db.query('SELECT count(*)::int AS count FROM identity.administrator_bootstrap'))
      .toEqual([{ count: 0 }]);
  });

  it('refuses ambiguous or ineligible targets without granting a role', async () => {
    const first = await createActiveIdentity();
    const second = await createActiveIdentity();

    await expect(command().execute(request())).rejects.toThrow();
    expect(await db.query("SELECT role_code FROM identity.role_grants WHERE role_code = 'MODERATOR'"))
      .toEqual([]);

    await db.query('UPDATE identity.sessions SET revoked_at = clock_timestamp() WHERE id = $1', [second.sessionId]);
    await expect(command().execute(request())).resolves.toBe('GRANTED');
    expect(await db.query("SELECT role_code FROM identity.role_grants WHERE user_id = $1 AND role_code = 'MODERATOR'", [first.userId]))
      .toEqual([{ role_code: 'MODERATOR' }]);
  });

  it('rejects a disabled, unverified or non-Cognito-only target without mutation', async () => {
    const target = await createActiveIdentity();
    await db.query('UPDATE identity.users SET email_verified = false WHERE id = $1', [target.userId]);

    await expect(command().execute(request())).rejects.toThrow();
    expect(await db.query('SELECT role_code FROM identity.role_grants WHERE user_id = $1 ORDER BY role_code',
      [target.userId])).toEqual([{ role_code: 'USER' }]);
    expect(await db.query("SELECT count(*)::int AS count FROM integration.audit_logs WHERE action = 'identity.role.granted'"))
      .toEqual([{ count: 0 }]);
  });

  it('rolls back the role grant if the audit record cannot be committed', async () => {
    const target = await createActiveIdentity();
    await db.query(`CREATE FUNCTION public.reject_moderator_grant_audit() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.action = 'identity.role.granted' THEN RAISE EXCEPTION 'audit fixture rejection'; END IF;
        RETURN NEW;
      END $$`);
    await db.query(`CREATE TRIGGER reject_moderator_grant_audit
      BEFORE INSERT ON integration.audit_logs FOR EACH ROW
      EXECUTE FUNCTION public.reject_moderator_grant_audit()`);

    try {
      await expect(command().execute(request())).rejects.toThrow();
      expect(await db.query('SELECT role_code FROM identity.role_grants WHERE user_id = $1 ORDER BY role_code',
        [target.userId])).toEqual([{ role_code: 'USER' }]);
    } finally {
      await db.query('DROP TRIGGER reject_moderator_grant_audit ON integration.audit_logs');
      await db.query('DROP FUNCTION public.reject_moderator_grant_audit()');
    }
  });
});
