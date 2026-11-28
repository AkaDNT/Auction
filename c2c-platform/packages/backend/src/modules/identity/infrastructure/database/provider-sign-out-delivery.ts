import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import type { EntityManager } from 'typeorm';
import { randomUUID } from 'node:crypto';

export type SignOutDelivery = { operationId: string; userId: string; sessionId: string; scope: 'CURRENT' | 'ALL'; leaseToken: string };

export class ProviderSignOutDelivery {
  constructor(private readonly uow: TypeOrmUnitOfWork) {}
  async claim(operationId: string): Promise<SignOutDelivery | null> {
    return this.uow.execute(async manager => {
      if (!await this.lockOwner(manager, operationId)) return null;
      // A crashed or delayed sender may already have reached Cognito. An expired
      // lease must never authorize a second global request automatically.
      await this.markExpired(manager, operationId);
      const leaseToken = randomUUID();
      const rows = await manager.query(`WITH claimed AS (UPDATE identity.provider_sign_out_operations
        SET status = 'IN_PROGRESS', lease_token = $2,
          lease_until = clock_timestamp() + interval '30 seconds', attempt_count = attempt_count + 1
        WHERE id = $1 AND status = 'PENDING'
        RETURNING id AS "operationId", user_id AS "userId", request_session_id AS "sessionId", scope)
        SELECT * FROM claimed`,
      [operationId, leaseToken]) as Array<Omit<SignOutDelivery, 'leaseToken'>>;
      return rows[0] ? { ...rows[0], leaseToken } : null;
    });
  }
  async finish(operationId: string, leaseToken: string, outcome: 'SUCCEEDED' | 'UNKNOWN'): Promise<boolean> {
    if (!['SUCCEEDED', 'UNKNOWN'].includes(outcome)) return false;
    return this.uow.execute(async manager => {
      if (!await this.lockOwner(manager, operationId)) return false;
      await this.markExpired(manager, operationId);
      const rows = await manager.query(`WITH finished AS (UPDATE identity.provider_sign_out_operations
        SET status = $3::varchar, completed_at = CASE WHEN $3::varchar = 'COMPLETED' THEN clock_timestamp() ELSE NULL END,
          lease_token = NULL, lease_until = NULL,
          last_error_code = CASE WHEN $3::varchar = 'REVIEW_REQUIRED' THEN 'PROVIDER_OUTCOME_UNKNOWN' ELSE NULL END
        WHERE id = $1 AND status = 'IN_PROGRESS' AND lease_token = $2
        RETURNING id) SELECT * FROM finished`, [operationId, leaseToken, outcome === 'SUCCEEDED' ? 'COMPLETED' : 'REVIEW_REQUIRED']);
      return rows.length === 1;
    });
  }
  private async lockOwner(manager: EntityManager, operationId: string): Promise<boolean> {
    const owners = await manager.query('SELECT user_id FROM identity.provider_sign_out_operations WHERE id = $1', [operationId]) as Array<{ user_id: string }>;
    if (!owners[0]) return false;
    await manager.query('SELECT id FROM identity.users WHERE id = $1 FOR NO KEY UPDATE', [owners[0].user_id]);
    await manager.query('SELECT id FROM identity.provider_sign_out_operations WHERE id = $1 FOR NO KEY UPDATE', [operationId]);
    return true;
  }
  private async markExpired(manager: EntityManager, operationId: string): Promise<void> {
    await manager.query(`UPDATE identity.provider_sign_out_operations
      SET status = 'REVIEW_REQUIRED', lease_token = NULL, lease_until = NULL,
        last_error_code = 'PROVIDER_DELIVERY_LEASE_EXPIRED'
      WHERE id = $1 AND status = 'IN_PROGRESS' AND lease_until <= clock_timestamp()`, [operationId]);
  }
}
