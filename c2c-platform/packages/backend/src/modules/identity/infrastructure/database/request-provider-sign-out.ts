import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { createHash, randomUUID } from 'node:crypto';
import { InvalidSessionError } from '../../application/errors/session.errors';
import { verifySessionCsrf } from '../../application/verify-session-csrf';

export class RequestProviderSignOut {
  constructor(private readonly uow: TypeOrmUnitOfWork, private readonly origin: string) {}
  async execute(credential: string, origin: unknown, csrf: unknown, scope: 'CURRENT' | 'ALL'): Promise<{ operationId: string; status: string }> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(credential) || !['CURRENT', 'ALL'].includes(scope)) throw new InvalidSessionError();
    const hash = createHash('sha256').update(credential).digest('hex');
    return this.uow.execute(async manager => {
      const owners = await manager.query('SELECT user_id FROM identity.sessions WHERE credential_hash = $1', [hash]) as Array<{ user_id: string }>;
      if (!owners[0]) throw new InvalidSessionError();
      const userId = owners[0].user_id;
      const accounts = await manager.query('SELECT account_status FROM identity.users WHERE id = $1 FOR NO KEY UPDATE', [userId]) as Array<{ account_status: string }>;
      if (accounts[0]?.account_status !== 'ACTIVE') throw new InvalidSessionError();
      await manager.query('SELECT id FROM identity.sessions WHERE credential_hash = $1 FOR NO KEY UPDATE', [hash]);
      const sessions = await manager.query(`SELECT id, csrf_token_hash,
        revoked_at IS NULL AND absolute_expires_at > clock_timestamp()
          AND idle_expires_at > clock_timestamp() AS active
        FROM identity.sessions WHERE credential_hash = $1`, [hash]) as Array<{ id: string; csrf_token_hash: string | null; active: boolean }>;
      const session = sessions[0];
      if (!session) throw new InvalidSessionError();
      verifySessionCsrf(origin, this.origin, csrf, session.csrf_token_hash ?? '');
      // Only an already persisted operation for this exact session/scope may replay
      // after revocation. It never revokes additional sessions on a retry.
      const previous = await manager.query(`SELECT id AS "operationId", status
        FROM identity.provider_sign_out_operations WHERE request_session_id = $1 AND scope = $2`,
      [session.id, scope]) as Array<{ operationId: string; status: string }>;
      if (previous[0]) return previous[0];
      if (!session.active) throw new InvalidSessionError();
      await manager.query(`UPDATE identity.sessions
        SET revoked_at = GREATEST(clock_timestamp(), created_at), version = version + 1
        WHERE user_id = $1 AND revoked_at IS NULL AND ($2 = 'ALL' OR id = $3)`, [userId, scope, session.id]);
      const operationId = randomUUID();
      await manager.query(`INSERT INTO identity.provider_sign_out_operations
        (id, user_id, request_session_id, scope, status) VALUES ($1, $2, $3, $4, 'PENDING')`,
      [operationId, userId, session.id, scope]);
      return { operationId, status: 'PENDING' };
    });
  }
}
