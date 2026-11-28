import type { EntityManager } from 'typeorm';
import { createHash } from 'node:crypto';
import { InvalidSessionError } from '../../application/errors/session.errors';
import { verifySessionCsrf } from '../../application/verify-session-csrf';

export class AuthorizeSessionCommand {
  async owner(manager: EntityManager, credential: string): Promise<string> {
    if (!manager.queryRunner?.isTransactionActive || !/^[A-Za-z0-9_-]{43}$/.test(credential)) throw new InvalidSessionError();
    const rows=await manager.query('SELECT user_id FROM identity.sessions WHERE credential_hash=$1',
      [createHash('sha256').update(credential).digest('hex')]) as Array<{user_id:string}>;
    if(!rows[0]) throw new InvalidSessionError();
    return rows[0].user_id;
  }
  async execute(manager: EntityManager, credential: string, origin: unknown, csrf: unknown, configuredOrigin: string): Promise<string> {
    return this.authorize(manager, credential, origin, csrf, configuredOrigin);
  }
  async executePrivileged(manager: EntityManager, credential: string, origin: unknown, csrf: unknown, configuredOrigin: string): Promise<string> {
    return this.authorize(manager, credential, origin, csrf, configuredOrigin, 'PRIVILEGED');
  }
  private async authorize(manager: EntityManager, credential: string, origin: unknown, csrf: unknown,
    configuredOrigin: string, requiredKind?: 'PRIVILEGED'): Promise<string> {
    const userId=await this.owner(manager,credential);
    const accounts=await manager.query('SELECT account_status,email_verified FROM identity.users WHERE id=$1 FOR SHARE',[userId]) as
      Array<{account_status:string;email_verified:boolean}>;
    if(accounts[0]?.account_status!=='ACTIVE'||!accounts[0].email_verified) throw new InvalidSessionError();
    const hash=createHash('sha256').update(credential).digest('hex');
    await manager.query('SELECT id FROM identity.sessions WHERE credential_hash=$1 FOR SHARE',[hash]);
    const rows=await manager.query(`SELECT csrf_token_hash,session_kind FROM identity.sessions WHERE credential_hash=$1 AND user_id=$2
      AND revoked_at IS NULL AND absolute_expires_at>clock_timestamp() AND idle_expires_at>clock_timestamp()`,[hash,userId]) as
      Array<{csrf_token_hash:string|null;session_kind:string}>;
    if(!rows[0] || (requiredKind !== undefined && rows[0].session_kind !== requiredKind)) throw new InvalidSessionError();
    verifySessionCsrf(origin,configuredOrigin,csrf,rows[0].csrf_token_hash??'');
    return userId;
  }
}
