import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { createHash } from 'node:crypto';
import { InvalidSessionError } from '../../application/errors/session.errors';

export class RecordSessionActivity {
  constructor(private readonly uow: TypeOrmUnitOfWork) {}
  async execute(credential: string, source: 'USER_ACTION' | 'CONTINUE'): Promise<void> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(credential) ||
        (source !== 'USER_ACTION' && source !== 'CONTINUE')) throw new InvalidSessionError();
    await this.uow.execute(async (manager) => {
      const hash = createHash('sha256').update(credential).digest('hex');
      const owners = await manager.query('SELECT user_id FROM identity.sessions WHERE credential_hash = $1', [hash]) as Array<{ user_id: string }>;
      if (!owners[0]) throw new InvalidSessionError();
      const accounts = await manager.query('SELECT account_status FROM identity.users WHERE id = $1 FOR SHARE', [owners[0].user_id]) as Array<{ account_status: string }>;
      if (accounts[0]?.account_status !== 'ACTIVE') throw new InvalidSessionError();
      const sessions = await manager.query(`SELECT id, session_kind, absolute_expires_at,
        idle_expires_at, last_activity_at, revoked_at FROM identity.sessions
        WHERE credential_hash = $1 FOR NO KEY UPDATE`, [hash]) as Array<{
          id: string; session_kind: string; absolute_expires_at: Date; idle_expires_at: Date;
          last_activity_at: Date; revoked_at: Date | null;
        }>;
      const session = sessions[0];
      const [{ now }] = await manager.query('SELECT clock_timestamp() AS now') as Array<{ now: Date }>;
      if (!session || session.revoked_at || now >= session.absolute_expires_at || now >= session.idle_expires_at) throw new InvalidSessionError();
      const privileged = session.session_kind === 'PRIVILEGED';
      const coalesce = privileged ? 60000 : 300000;
      if (source === 'USER_ACTION' && now.getTime() - session.last_activity_at.getTime() < coalesce) return;
      await manager.query(`UPDATE identity.sessions SET last_activity_at = $2,
        idle_expires_at = LEAST(absolute_expires_at, $2::timestamptz + $3::interval),
        version = version + 1 WHERE id = $1`,
      [session.id, now, privileged ? '30 minutes' : '12 hours']);
    });
  }
}
