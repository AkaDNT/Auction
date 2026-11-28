import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { createHash } from 'node:crypto';
import { InvalidSessionError } from '../../application/errors/session.errors';

export type ActiveSession = { sessionId: string; userId: string; expiresAt: Date; absoluteExpiresAt: Date };

export class ReadActiveSession {
  constructor(private readonly uow: TypeOrmUnitOfWork) {}
  async execute(credential: string): Promise<ActiveSession> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(credential)) throw new InvalidSessionError();
    return this.uow.execute(async (manager) => {
      const hash = createHash('sha256').update(credential).digest('hex');
      const identities = await manager.query(
        'SELECT user_id FROM identity.sessions WHERE credential_hash = $1', [hash],
      ) as Array<{ user_id: string }>;
      if (!identities[0]) throw new InvalidSessionError();
      const userId = identities[0].user_id;
      const accounts = await manager.query(
        'SELECT account_status FROM identity.users WHERE id = $1 FOR SHARE', [userId],
      ) as Array<{ account_status: string }>;
      if (accounts[0]?.account_status !== 'ACTIVE') throw new InvalidSessionError();
      // Account precedes session in the lock order; re-read after account lock.
      const sessions = await manager.query(`SELECT id, absolute_expires_at, idle_expires_at, revoked_at
        FROM identity.sessions WHERE credential_hash = $1 AND user_id = $2 FOR SHARE`, [hash, userId]) as
        Array<{ id: string; absolute_expires_at: Date; idle_expires_at: Date; revoked_at: Date | null }>;
      const session = sessions[0];
      const [{ now }] = await manager.query('SELECT clock_timestamp() AS now') as Array<{ now: Date }>;
      if (!session || session.revoked_at || now >= session.absolute_expires_at || now >= session.idle_expires_at) {
        throw new InvalidSessionError();
      }
      return { sessionId: session.id, userId, absoluteExpiresAt: session.absolute_expires_at,
        expiresAt: new Date(Math.min(session.absolute_expires_at.getTime(), session.idle_expires_at.getTime())) };
    });
  }
}
