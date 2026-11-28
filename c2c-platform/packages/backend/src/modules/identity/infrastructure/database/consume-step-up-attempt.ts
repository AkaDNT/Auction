import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { createHash } from 'node:crypto';

export type ConsumedStepUpAttempt = { attemptId: string; sessionId: string; userId: string; ciphertext: Buffer; keyVersion: number };
export class ConsumeStepUpAttempt {
  constructor(private readonly uow: TypeOrmUnitOfWork) {}
  async execute(state: string, binding: string, credential: string): Promise<ConsumedStepUpAttempt | null> {
    if ([state, binding, credential].some(value => !/^[A-Za-z0-9_-]{43}$/.test(value))) return null;
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    return this.uow.execute(async manager => {
      const attempts = await manager.query(`SELECT a.id, b.session_id, a.encrypted_payload, a.key_version
        FROM identity.login_attempts a JOIN identity.step_up_attempts b ON b.attempt_id = a.id
        WHERE a.state_hash = $1 AND a.binding_hash = $2 AND a.consumed_at IS NULL
          AND b.activated_session_id IS NULL FOR NO KEY UPDATE OF a`, [hash(state), hash(binding)]) as
        Array<{ id: string; session_id: string; encrypted_payload: Buffer; key_version: number }>;
      const attempt = attempts[0];
      if (!attempt) return null;
      const owners = await manager.query('SELECT user_id FROM identity.sessions WHERE id = $1 AND credential_hash = $2',
        [attempt.session_id, hash(credential)]) as Array<{ user_id: string }>;
      if (!owners[0]) return null;
      const userId = owners[0].user_id;
      const accounts = await manager.query('SELECT account_status FROM identity.users WHERE id = $1 FOR SHARE', [userId]) as Array<{ account_status: string }>;
      if (accounts[0]?.account_status !== 'ACTIVE') return null;
      await manager.query('SELECT id FROM identity.sessions WHERE id = $1 FOR SHARE', [attempt.session_id]);
      const active = await manager.query(`SELECT id FROM identity.sessions WHERE id = $1 AND revoked_at IS NULL
        AND absolute_expires_at > clock_timestamp() AND idle_expires_at > clock_timestamp()`, [attempt.session_id]);
      if (!active.length) return null;
      const consumed = await manager.query(`WITH consumed AS (UPDATE identity.login_attempts
        SET consumed_at = clock_timestamp() WHERE id = $1 AND consumed_at IS NULL AND expires_at > clock_timestamp()
        RETURNING id) SELECT id FROM consumed`, [attempt.id]);
      if (!consumed.length) return null;
      return { attemptId: attempt.id, sessionId: attempt.session_id, userId,
        ciphertext: attempt.encrypted_payload, keyVersion: attempt.key_version };
    });
  }
}
