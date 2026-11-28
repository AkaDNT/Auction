import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import type { TokenCipher } from '../../application/ports/token-cipher';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { IdentityAccountNotActiveError } from '../../application/errors/identity-account.errors';
import type { UserSessionCreator } from '../../application/ports/user-session-creator';
import { SessionSignOutInProgressError } from '../../application/errors/session.errors';
import { InvalidLoginAttemptError } from '../../application/errors/login-attempt.errors';

export class CreateUserSession implements UserSessionCreator {
  constructor(private readonly uow: TypeOrmUnitOfWork, private readonly cipher: TokenCipher) {}
  async execute(userId: string, tokens: Buffer, refreshExpiresAt: Date, accessExpiresAt?: Date, attemptId?: string, csrfToken?: string): Promise<string> {
    if (csrfToken !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(csrfToken)) throw new Error('Session CSRF token is invalid.');
    if (!Number.isFinite(refreshExpiresAt.getTime()) || tokens.length === 0 ||
        (accessExpiresAt !== undefined && !Number.isFinite(accessExpiresAt.getTime()))) {
      throw new Error('Session provider token metadata is invalid.');
    }
    const sessionId = randomUUID();
    const credential = randomBytes(32).toString('base64url');
    const encrypted = await this.cipher.encrypt(tokens, { userId, sessionId });
    await this.uow.execute(async (manager) => {
      if (attemptId !== undefined) {
        const attempts = await manager.query(`SELECT id FROM identity.login_attempts
          WHERE id = $1 AND consumed_at IS NOT NULL AND expires_at > clock_timestamp()
          FOR NO KEY UPDATE`, [attemptId]);
        if (!attempts.length) throw new Error('Login attempt is invalid or expired.');
        const prior = await manager.query('SELECT session_id FROM identity.login_attempt_sessions WHERE attempt_id = $1', [attemptId]);
        if (prior.length) throw new Error('Login attempt has already created a session.');
      }
      const accounts = await manager.query(
        'SELECT account_status FROM identity.users WHERE id = $1 FOR NO KEY UPDATE', [userId],
      ) as Array<{ account_status: string }>;
      if (accounts[0]?.account_status !== 'ACTIVE') throw new IdentityAccountNotActiveError();
      const unresolvedSignOut = await manager.query(`SELECT id FROM identity.provider_sign_out_operations
        WHERE user_id = $1 AND scope = 'ALL' AND status <> 'COMPLETED' LIMIT 1`, [userId]);
      if (unresolvedSignOut.length) throw new SessionSignOutInProgressError();
      const staleAfterSignOut = await manager.query(`SELECT operation.id
        FROM identity.provider_sign_out_operations operation
        WHERE operation.user_id = $1 AND operation.scope = 'ALL' AND operation.status = 'COMPLETED'
          AND NOT EXISTS (SELECT 1 FROM identity.login_attempts attempt
            WHERE attempt.id = $2::uuid AND attempt.created_at > operation.completed_at)
        LIMIT 1`, [userId, attemptId ?? null]);
      if (staleAfterSignOut.length) throw new InvalidLoginAttemptError();
      const [{ now }] = await manager.query('SELECT clock_timestamp() AS now') as Array<{ now: Date }>;
      const absolute = new Date(Math.min(now.getTime() + 7 * 86400000, refreshExpiresAt.getTime()));
      if (absolute <= now) throw new Error('Provider refresh token has expired.');
      const idle = new Date(Math.min(now.getTime() + 12 * 3600000, absolute.getTime()));
      await manager.query(`INSERT INTO identity.sessions
        (id, user_id, credential_hash, session_kind, created_at, absolute_expires_at,
         idle_expires_at, last_activity_at, csrf_token_hash)
        VALUES ($1, $2, $3, 'USER', $4, $5, $6, $4, $7)`,
      [sessionId, userId, createHash('sha256').update(credential).digest('hex'), now, absolute, idle,
        csrfToken === undefined ? null : createHash('sha256').update(csrfToken).digest('hex')]);
      await manager.query(`INSERT INTO identity.session_provider_tokens
        (session_id, encrypted_token_bundle, key_version, provider_expires_at,
         access_expires_at, refresh_expires_at)
        VALUES ($1, $2, $3, $4, $5, $4)`,
      [sessionId, encrypted.ciphertext, encrypted.keyVersion, refreshExpiresAt, accessExpiresAt ?? null]);
      if (attemptId !== undefined) {
        await manager.query('INSERT INTO identity.login_attempt_sessions (attempt_id, session_id) VALUES ($1, $2)',
          [attemptId, sessionId]);
      }
    });
    return credential;
  }
}
