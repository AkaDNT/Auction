import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import type { DeliverProviderSignOut } from './deliver-provider-sign-out';

export class DispatchProviderSignOuts {
  constructor(private readonly uow: TypeOrmUnitOfWork, private readonly delivery: DeliverProviderSignOut) {}
  async execute(limit = 20, signal?: AbortSignal): Promise<{ examined: number; completed: number }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Sign-out batch limit is invalid.');
    // Discovery is only a hint. Delivery claims each item under the account-first
    // lock protocol; never claim operation rows here before their account lock.
    const rows = await this.uow.execute(manager => manager.query(`SELECT id
      FROM identity.provider_sign_out_operations
      WHERE status = 'PENDING' OR (status = 'IN_PROGRESS' AND lease_until <= clock_timestamp())
      ORDER BY created_at, id LIMIT $1`, [limit])) as Array<{ id: string }>;
    let completed = 0;
    let examined = 0;
    for (const row of rows) {
      if (signal?.aborted) break;
      examined += 1;
      if (await this.delivery.execute(row.id)) completed += 1;
    }
    return { examined, completed };
  }
}
