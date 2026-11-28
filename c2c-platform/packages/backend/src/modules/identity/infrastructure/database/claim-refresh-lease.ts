import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { randomUUID } from 'node:crypto';
import { InvalidSessionError, SessionRefreshInProgressError } from '../../application/errors/session.errors';

export type { RefreshLease } from '../../application/refresh-user-session';
import type { RefreshLease } from '../../application/refresh-user-session';
export class ClaimRefreshLease {
  constructor(private readonly uow: TypeOrmUnitOfWork) {}
  async execute(sessionId: string, userId: string): Promise<RefreshLease | null> {
    return this.uow.execute(async (manager) => {
      const accounts = await manager.query('SELECT account_status FROM identity.users WHERE id = $1 FOR SHARE', [userId]) as Array<{ account_status: string }>;
      if (accounts[0]?.account_status !== 'ACTIVE') throw new InvalidSessionError();
      const sessions = await manager.query(`SELECT id FROM identity.sessions
        WHERE id = $1 AND user_id = $2 FOR NO KEY UPDATE`, [sessionId, userId]);
      if (!sessions.length) throw new InvalidSessionError();
      await manager.query('SELECT session_id FROM identity.session_provider_tokens WHERE session_id = $1 FOR NO KEY UPDATE', [sessionId]);
      const [state] = await manager.query(`SELECT
        s.revoked_at IS NULL AND s.absolute_expires_at > clock_timestamp()
          AND s.idle_expires_at > clock_timestamp() AS active,
        t.access_expires_at IS NOT NULL AND t.refresh_expires_at > clock_timestamp() AS metadata_valid,
        t.refresh_lease_token IS NOT NULL AS leased,
        t.refresh_lease_until <= clock_timestamp() AS abandoned,
        t.access_expires_at > clock_timestamp() AS access_valid,
        t.refresh_version::text AS version
        FROM identity.sessions s JOIN identity.session_provider_tokens t ON t.session_id = s.id
        WHERE s.id = $1`, [sessionId]);
      if (!state?.active || !state.metadata_valid || state.abandoned) {
        // An abandoned lease can mean the provider rotated a token whose response was lost.
        // Do not retry an unknown external outcome with the old refresh token.
        throw new InvalidSessionError();
      }
      if (state.leased) throw new SessionRefreshInProgressError();
      if (state.access_valid) return null;
      const token = randomUUID();
      await manager.query(`UPDATE identity.session_provider_tokens
        SET refresh_lease_token = $2, refresh_lease_until = clock_timestamp() + interval '15 seconds'
        WHERE session_id = $1`, [sessionId, token]);
      return { token, version: state.version };
    });
  }
}
