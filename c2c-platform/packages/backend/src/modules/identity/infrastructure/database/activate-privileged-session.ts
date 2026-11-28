import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import type { TokenCipher } from '../../application/ports/token-cipher';
import type { VerifiedExternalIdentity } from '../../application/ports/identity-token-verifier';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { InvalidSessionError } from '../../application/errors/session.errors';
import { PostgresPermissionReader } from './postgres-permission-reader';

export type PrivilegedActivation = { attemptId: string; originalSessionId: string; userId: string;
  identity: VerifiedExternalIdentity; authenticationTimeSeconds: number; tokens: Buffer;
  accessExpiresAt: Date; refreshExpiresAt: Date };
export class ActivatePrivilegedSession {
  constructor(private readonly uow: TypeOrmUnitOfWork, private readonly cipher: TokenCipher, private readonly mode: string) {}
  async execute(input: PrivilegedActivation): Promise<{ credential: string; csrfToken: string }> {
    if (!['local', 'sandbox'].includes(this.mode) || !input.identity.emailVerified || !input.tokens.length ||
        !Number.isSafeInteger(input.authenticationTimeSeconds) || input.authenticationTimeSeconds < 0 ||
        !Number.isFinite(input.accessExpiresAt.getTime()) || !Number.isFinite(input.refreshExpiresAt.getTime())) throw new InvalidSessionError();
    const sessionId = randomUUID();
    const credential = randomBytes(32).toString('base64url');
    const csrfToken = randomBytes(32).toString('base64url');
    const encrypted = await this.cipher.encrypt(input.tokens, { userId: input.userId, sessionId });
    await this.uow.execute(async manager => {
      const attempts = await manager.query(`SELECT a.id FROM identity.login_attempts a
        JOIN identity.step_up_attempts b ON b.attempt_id=a.id
        WHERE a.id=$1 AND b.session_id=$2 AND b.activated_session_id IS NULL
          AND a.consumed_at IS NOT NULL FOR NO KEY UPDATE OF a`,[input.attemptId,input.originalSessionId]);
      if (!attempts.length) throw new InvalidSessionError();
      const accounts = await manager.query('SELECT account_status,email_verified FROM identity.users WHERE id=$1 FOR NO KEY UPDATE',[input.userId]) as
        Array<{ account_status: string; email_verified: boolean }>;
      if(accounts[0]?.account_status!=='ACTIVE' || !accounts[0].email_verified) throw new InvalidSessionError();
      const permissions = await new PostgresPermissionReader().readForAccount(manager,input.userId);
      if(!permissions.length) throw new InvalidSessionError();
      await manager.query('SELECT id FROM identity.sessions WHERE id=$1 AND user_id=$2 FOR NO KEY UPDATE',[input.originalSessionId,input.userId]);
      const eligible = await manager.query(`SELECT s.id FROM identity.sessions s
        JOIN identity.login_attempts a ON a.id=$3
        WHERE s.id=$1 AND s.user_id=$2 AND s.revoked_at IS NULL
          AND s.absolute_expires_at>clock_timestamp() AND s.idle_expires_at>clock_timestamp()
          AND a.expires_at>clock_timestamp()
          AND to_timestamp($4::double precision)<=clock_timestamp()
          AND to_timestamp($4::double precision)>=clock_timestamp()-interval '5 minutes'
          AND $5::timestamptz>clock_timestamp() AND $6::timestamptz>clock_timestamp()`,
      [input.originalSessionId,input.userId,input.attemptId,input.authenticationTimeSeconds,input.accessExpiresAt,input.refreshExpiresAt]);
      if(!eligible.length) throw new InvalidSessionError();
      const identities = await manager.query(`SELECT id FROM identity.user_identities WHERE user_id=$1 AND provider=$2 AND provider_subject=$3`,
        [input.userId,input.identity.provider,input.identity.subject]);
      if(!identities.length) throw new InvalidSessionError();
      const pending = await manager.query("SELECT id FROM identity.provider_sign_out_operations WHERE user_id=$1 AND scope='ALL' AND status<>'COMPLETED'",[input.userId]);
      if(pending.length) throw new InvalidSessionError();
      await manager.query(`WITH timing AS (SELECT clock_timestamp() AS now)
        INSERT INTO identity.sessions (id,user_id,credential_hash,session_kind,created_at,absolute_expires_at,idle_expires_at,last_activity_at,csrf_token_hash)
        SELECT $1,$2,$3,'PRIVILEGED',timing.now,
          LEAST(s.absolute_expires_at,$5::timestamptz,timing.now+interval '12 hours'),
          LEAST(s.absolute_expires_at,$5::timestamptz,timing.now+interval '30 minutes'),timing.now,$4
        FROM identity.sessions s CROSS JOIN timing WHERE s.id=$6`,
      [sessionId,input.userId,createHash('sha256').update(credential).digest('hex'),createHash('sha256').update(csrfToken).digest('hex'),input.refreshExpiresAt,input.originalSessionId]);
      await manager.query(`INSERT INTO identity.session_provider_tokens
        (session_id,encrypted_token_bundle,key_version,provider_expires_at,access_expires_at,refresh_expires_at)
        VALUES ($1,$2,$3,$4,$5,$4)`,[sessionId,encrypted.ciphertext,encrypted.keyVersion,input.refreshExpiresAt,input.accessExpiresAt]);
      await manager.query('UPDATE identity.sessions SET revoked_at=clock_timestamp(),version=version+1 WHERE id=$1',[input.originalSessionId]);
      await manager.query('UPDATE identity.step_up_attempts SET activated_session_id=$2 WHERE attempt_id=$1',[input.attemptId,sessionId]);
      await manager.query(`INSERT INTO integration.audit_logs (id,actor_id,action,resource_type,resource_id,reason)
        VALUES ($1,$2,'identity.session.privileged.activated','identity.session',$3,'Verified provider step-up activation')`,
      [randomUUID(),input.userId,sessionId]);
    });
    return { credential,csrfToken };
  }
}
