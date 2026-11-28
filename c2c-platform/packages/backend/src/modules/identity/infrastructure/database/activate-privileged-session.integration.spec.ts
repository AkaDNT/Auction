import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { LocalTokenCipher } from '../crypto/local-token-cipher';
import { CreateUserSession } from './create-user-session';
import { StoreStepUpAttempt } from './store-step-up-attempt';
import { ConsumeStepUpAttempt } from './consume-step-up-attempt';
import { ActivatePrivilegedSession, type PrivilegedActivation } from './activate-privileged-session';

describe('Atomic local privileged activation persistence', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  let cipher: LocalTokenCipher;
  let activate: ActivatePrivilegedSession;
  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
    cipher = new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local');
    activate = new ActivatePrivilegedSession(new TypeOrmUnitOfWork(db), cipher, 'local');
  });
  afterAll(async () => { await dispose(); });
  async function fixture(permission = true): Promise<PrivilegedActivation> {
    const [{ now_seconds: databaseTimeSeconds }] = await db.query(
      'SELECT floor(extract(epoch FROM clock_timestamp()))::bigint::text AS now_seconds',
    ) as Array<{ now_seconds: string }>;
    const nowSeconds = Number(databaseTimeSeconds);
    const nowMilliseconds = nowSeconds * 1000;
    const userId = randomUUID();
    const subject = randomUUID();
    const provider = 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture';
    await db.query('INSERT INTO identity.users (id, email_verified) VALUES ($1, true)', [userId]);
    await db.query('INSERT INTO identity.user_identities (id,user_id,provider,provider_subject) VALUES ($1,$2,$3,$4)', [randomUUID(),userId,provider,subject]);
    if (permission) await db.query("INSERT INTO identity.role_grants (user_id,role_code) VALUES ($1,'MODERATOR')", [userId]);
    const uow = new TypeOrmUnitOfWork(db);
    const csrf = randomBytes(32).toString('base64url');
    const credential = await new CreateUserSession(uow,cipher).execute(userId, Buffer.from('old fixture'),new Date(nowMilliseconds+86400000),undefined,undefined,csrf);
    const binding = randomBytes(32).toString('base64url');
    const attempt = await new StoreStepUpAttempt(uow,cipher,'http://localhost:3000').execute(credential,'http://localhost:3000',csrf,binding);
    const consumed = await new ConsumeStepUpAttempt(uow).execute(attempt.state,binding,credential);
    if (!consumed) throw new Error('Step-up fixture failed.');
    return { attemptId: consumed.attemptId, originalSessionId: consumed.sessionId, userId,
      identity: { provider, subject, emailVerified: true }, authenticationTimeSeconds: nowSeconds,
      tokens: Buffer.from('new provider fixture'), accessExpiresAt: new Date(nowMilliseconds+900000), refreshExpiresAt: new Date(nowMilliseconds+86400000) };
  }
  it('creates a new privileged credential and revokes its original session atomically', async () => {
    const input = await fixture();
    const result = await activate.execute(input);
    expect(result.credential).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(result.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const rows = await db.query(`SELECT session_kind, revoked_at IS NOT NULL AS revoked FROM identity.sessions WHERE user_id=$1 ORDER BY created_at`,[input.userId]);
    expect(rows).toEqual([{session_kind:'USER',revoked:true},{session_kind:'PRIVILEGED',revoked:false}]);
    const [created] = await db.query(`SELECT id, csrf_token_hash, absolute_expires_at <= created_at + interval '12 hours' AS capped,
      idle_expires_at <= created_at + interval '30 minutes' AS idle_capped FROM identity.sessions WHERE credential_hash=$1`,[createHash('sha256').update(result.credential).digest('hex')]);
    expect(created).toMatchObject({csrf_token_hash:createHash('sha256').update(result.csrfToken).digest('hex'),capped:true,idle_capped:true});
    const [token] = await db.query('SELECT encrypted_token_bundle,key_version FROM identity.session_provider_tokens WHERE session_id=$1',[created.id]);
    expect(await cipher.decrypt({ciphertext:token.encrypted_token_bundle,keyVersion:token.key_version},{sessionId:created.id,userId:input.userId})).toEqual(input.tokens);
    expect(await db.query("SELECT action FROM integration.audit_logs WHERE actor_id=$1 AND resource_id=$2",[input.userId,created.id]))
      .toEqual([{action:'identity.session.privileged.activated'}]);
    await expect(activate.execute(input)).rejects.toMatchObject({code:'INVALID_SESSION'});
  });
  it('allows exactly one activation for concurrent uses of the consumed attempt',async()=>{
    const input=await fixture();
    const results=await Promise.allSettled([activate.execute(input),activate.execute(input)]);
    expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(1);
    expect(await db.query("SELECT count(*)::int AS count FROM identity.sessions WHERE user_id=$1 AND session_kind='PRIVILEGED'",[input.userId])).toEqual([{count:1}]);
  });
  it('rolls back rotation, revocation and attempt activation when the audit write fails',async()=>{
    const input=await fixture();
    await db.query(`CREATE FUNCTION integration.reject_activation_audit_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture audit unavailable'; END $$`);
    await db.query(`CREATE TRIGGER reject_activation_audit_fixture BEFORE INSERT ON integration.audit_logs
      FOR EACH ROW EXECUTE FUNCTION integration.reject_activation_audit_fixture()`);
    try {
      await expect(activate.execute(input)).rejects.toThrow('fixture audit unavailable');
      expect(await db.query('SELECT revoked_at FROM identity.sessions WHERE id=$1',[input.originalSessionId])).toEqual([{revoked_at:null}]);
      expect(await db.query("SELECT count(*)::int AS count FROM identity.sessions WHERE user_id=$1 AND session_kind='PRIVILEGED'",[input.userId])).toEqual([{count:0}]);
      expect(await db.query('SELECT activated_session_id FROM identity.step_up_attempts WHERE attempt_id=$1',[input.attemptId])).toEqual([{activated_session_id:null}]);
    } finally {
      await db.query('DROP TRIGGER reject_activation_audit_fixture ON integration.audit_logs');
      await db.query('DROP FUNCTION integration.reject_activation_audit_fixture()');
    }
  });
  it.each(['no permission','wrong subject','stale evidence','revoked original'])('rejects %s without granting a new session',async failure=>{
    const input=await fixture(failure!=='no permission');
    if(failure==='wrong subject') input.identity.subject=randomUUID();
    if(failure==='stale evidence') input.authenticationTimeSeconds-=301;
    if(failure==='revoked original') await db.query('UPDATE identity.sessions SET revoked_at=clock_timestamp() WHERE id=$1',[input.originalSessionId]);
    await expect(activate.execute(input)).rejects.toMatchObject({code:'INVALID_SESSION'});
    expect(await db.query("SELECT count(*)::int AS count FROM identity.sessions WHERE user_id=$1 AND session_kind='PRIVILEGED'",[input.userId])).toEqual([{count:0}]);
  });
});
