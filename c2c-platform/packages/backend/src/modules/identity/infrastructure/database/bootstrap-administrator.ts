import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { createHash, randomUUID } from 'node:crypto';

export type BootstrapAdministratorRequest = {
  operationId: string;
  userId: string;
  provider: string;
  subject: string;
  operatorReference: string;
  reason: string;
  confirmation: string;
};

export class BootstrapAdministrator {
  constructor(private readonly unitOfWork: TypeOrmUnitOfWork) {}

  async execute(request: BootstrapAdministratorRequest): Promise<void> {
    if (request.confirmation !== `BOOTSTRAP ADMIN ${request.userId}` ||
        !request.operatorReference.trim() || !request.reason.trim()) {
      throw new Error('Administrator bootstrap confirmation and provenance are required.');
    }
    const hash = createHash('sha256').update(JSON.stringify([
      request.userId, request.provider, request.subject,
      request.operatorReference, request.reason,
    ])).digest('hex');
    await this.unitOfWork.execute(async (manager) => {
      // Dedicated transaction advisory lock serializes the singleton bootstrap operation.
      await manager.query('SELECT pg_advisory_xact_lock($1::bigint)', ['733418260194']);
      const prior = await manager.query(`SELECT operation_id, request_hash
        FROM identity.administrator_bootstrap WHERE singleton = true`) as
        Array<{ operation_id: string; request_hash: string }>;
      if (prior[0]) {
        if (prior[0].operation_id === request.operationId && prior[0].request_hash === hash) return;
        throw new Error('Administrator bootstrap has already completed.');
      }
      const accounts = await manager.query(`SELECT u.id FROM identity.users u
        WHERE u.id = $1 AND u.account_status = 'ACTIVE' AND u.email_verified = true
        FOR NO KEY UPDATE`, [request.userId]) as Array<{ id: string }>;
      const identities = await manager.query(`SELECT user_id FROM identity.user_identities
        WHERE user_id = $1 AND provider = $2 AND provider_subject = $3`,
      [request.userId, request.provider, request.subject]) as Array<{ user_id: string }>;
      if (!accounts.length || !identities.length) {
        throw new Error('Administrator bootstrap target is not eligible.');
      }
      await manager.query(`INSERT INTO identity.role_grants (user_id, role_code)
        VALUES ($1, 'ADMIN') ON CONFLICT DO NOTHING`, [request.userId]);
      await manager.query(`INSERT INTO integration.audit_logs
        (id, action, resource_type, resource_id, reason, after_data)
        VALUES ($1, 'identity.admin.bootstrapped', 'identity.user', $2, $3, $4::jsonb)`,
      [randomUUID(), request.userId, request.reason, JSON.stringify({
        actorType: 'SYSTEM_BOOTSTRAP', operatorReference: request.operatorReference,
        operationId: request.operationId, role: 'ADMIN',
      })]);
      await manager.query(`INSERT INTO identity.administrator_bootstrap
        (singleton, operation_id, request_hash, user_id) VALUES (true, $1, $2, $3)`,
      [request.operationId, hash, request.userId]);
    });
  }
}
