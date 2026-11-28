import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import type { TokenCipher } from '../../application/ports/token-cipher';
import type { RefreshLease } from './claim-refresh-lease';

export class CompleteRefreshLease {
  constructor(private readonly uow: TypeOrmUnitOfWork, private readonly cipher: TokenCipher) {}
  async execute(sessionId: string, userId: string, lease: RefreshLease,
    tokens: Buffer, accessExpiresAt: Date): Promise<boolean> {
    if (!tokens.length || !Number.isFinite(accessExpiresAt.getTime())) {
      throw new Error('Refresh result metadata is invalid.');
    }
    const encrypted = await this.cipher.encrypt(tokens, { userId, sessionId });
    return this.uow.execute(async (manager) => {
      const users = await manager.query('SELECT account_status FROM identity.users WHERE id = $1 FOR SHARE', [userId]) as Array<{ account_status: string }>;
      if (users[0]?.account_status !== 'ACTIVE') return false;
      const sessions = await manager.query('SELECT id FROM identity.sessions WHERE id = $1 AND user_id = $2 FOR NO KEY UPDATE', [sessionId, userId]);
      if (!sessions.length) return false;
      await manager.query('SELECT session_id FROM identity.session_provider_tokens WHERE session_id = $1 FOR NO KEY UPDATE', [sessionId]);
      const rows = await manager.query(`UPDATE identity.session_provider_tokens t
        SET encrypted_token_bundle = $4, key_version = $5, access_expires_at = $6,
          refresh_version = refresh_version + 1, refresh_lease_token = NULL,
          refresh_lease_until = NULL, updated_at = clock_timestamp()
        FROM identity.sessions s
        WHERE t.session_id = $1 AND s.id = t.session_id AND s.user_id = $7
          AND t.refresh_lease_token = $2 AND t.refresh_version = $3::bigint
          AND t.refresh_lease_until > clock_timestamp()
          AND t.refresh_expires_at > clock_timestamp()
          AND s.revoked_at IS NULL AND s.absolute_expires_at > clock_timestamp()
          AND s.idle_expires_at > clock_timestamp() AND $6::timestamptz > clock_timestamp()
        RETURNING t.session_id`,
      [sessionId, lease.token, lease.version, encrypted.ciphertext, encrypted.keyVersion, accessExpiresAt, userId]);
      // TypeORM raw UPDATE returns [returned rows, affected count].
      return rows[1] === 1;
    });
  }
}
