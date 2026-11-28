import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { createHash } from 'node:crypto';
import { InvalidSessionError } from '../../application/errors/session.errors';
import { verifySessionCsrf } from '../../application/verify-session-csrf';

export class VerifySessionMutation {
  constructor(private readonly uow: TypeOrmUnitOfWork, private readonly origin: string) {}
  async execute(credential: string, origin: unknown, csrf: unknown): Promise<void> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(credential)) throw new InvalidSessionError();
    await this.uow.execute(async (manager) => {
      const hash = createHash('sha256').update(credential).digest('hex');
      const owners = await manager.query('SELECT user_id FROM identity.sessions WHERE credential_hash = $1', [hash]) as Array<{ user_id: string }>;
      if (!owners[0]) throw new InvalidSessionError();
      const accounts = await manager.query('SELECT account_status FROM identity.users WHERE id = $1 FOR SHARE', [owners[0].user_id]) as Array<{ account_status: string }>;
      if (accounts[0]?.account_status !== 'ACTIVE') throw new InvalidSessionError();
      await manager.query('SELECT id FROM identity.sessions WHERE credential_hash = $1 FOR SHARE', [hash]);
      const rows = await manager.query(`SELECT csrf_token_hash FROM identity.sessions
        WHERE credential_hash = $1 AND revoked_at IS NULL
          AND absolute_expires_at > clock_timestamp() AND idle_expires_at > clock_timestamp()`, [hash]) as Array<{ csrf_token_hash: string | null }>;
      if (!rows[0]) throw new InvalidSessionError();
      verifySessionCsrf(origin, this.origin, csrf, rows[0].csrf_token_hash ?? '');
    });
  }
}
