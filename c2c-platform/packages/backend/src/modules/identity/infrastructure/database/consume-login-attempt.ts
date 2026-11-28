import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { createHash } from 'node:crypto';

export class ConsumeLoginAttempt {
  constructor(private readonly uow: TypeOrmUnitOfWork) {}
  async execute(state: string, binding: string): Promise<{ attemptId: string; ciphertext: Buffer; keyVersion: number } | null> {
    return this.uow.execute(async (manager) => {
      const [rows] = await manager.query(`UPDATE identity.login_attempts
        SET consumed_at = clock_timestamp()
        WHERE state_hash = $1 AND binding_hash = $2 AND consumed_at IS NULL
          AND expires_at > clock_timestamp()
          AND NOT EXISTS (SELECT 1 FROM identity.step_up_attempts s WHERE s.attempt_id = identity.login_attempts.id)
          RETURNING id, encrypted_payload, key_version`,
      [createHash('sha256').update(state).digest('hex'), createHash('sha256').update(binding).digest('hex')]) as
        [Array<{ id: string; encrypted_payload: Buffer; key_version: number }>, number];
      return rows[0] ? { attemptId: rows[0].id, ciphertext: rows[0].encrypted_payload,
        keyVersion: rows[0].key_version } : null;
    });
  }
}
