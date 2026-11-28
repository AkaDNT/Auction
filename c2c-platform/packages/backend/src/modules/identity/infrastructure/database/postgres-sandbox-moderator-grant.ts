import { createHash, randomUUID } from 'node:crypto';
import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import type {
  SandboxModeratorGrantPort,
  SandboxModeratorGrantRequest,
  SandboxModeratorGrantResult,
} from '../../application/ports/sandbox-moderator-grant';

export class PostgresSandboxModeratorGrant implements SandboxModeratorGrantPort {
  constructor(private readonly unitOfWork: TypeOrmUnitOfWork) {}

  async grantToOnlyActiveIdentity(
    request: SandboxModeratorGrantRequest,
  ): Promise<SandboxModeratorGrantResult> {
    const requestHash = createHash('sha256').update(JSON.stringify([
      request.provider, request.operatorReference, request.reason, request.confirmation,
    ])).digest('hex');

    return this.unitOfWork.execute(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [request.operationId]);
      const prior = await manager.query(`SELECT resource_id, after_data->>'requestHash' AS request_hash
        FROM integration.audit_logs
        WHERE action = 'identity.role.granted' AND after_data->>'operationId' = $1
        FOR UPDATE`, [request.operationId]) as Array<{ resource_id: string; request_hash: string }>;
      if (prior[0]) {
        if (prior[0].request_hash !== requestHash) {
          throw new Error('Sandbox moderator grant idempotency key conflicts with a different request.');
        }
        return 'GRANTED';
      }

      const targets = await manager.query(`SELECT DISTINCT u.id AS user_id, i.provider_subject
        FROM identity.sessions s
        JOIN identity.users u ON u.id = s.user_id
        JOIN identity.user_identities i ON i.user_id = u.id AND i.provider = $1
        WHERE s.revoked_at IS NULL AND s.session_kind = 'USER'
          AND s.idle_expires_at > clock_timestamp()
          AND s.absolute_expires_at > clock_timestamp()
          AND u.account_status = 'ACTIVE' AND u.email_verified = true
        ORDER BY u.id, i.provider_subject`, [request.provider]) as
        Array<{ user_id: string; provider_subject: string }>;
      if (targets.length !== 1) {
        throw new Error('Exactly one active verified sandbox Cognito identity is required.');
      }

      const [target] = targets;
      const accounts = await manager.query(`SELECT id FROM identity.users
        WHERE id = $1 AND account_status = 'ACTIVE' AND email_verified = true
        FOR NO KEY UPDATE`, [target.user_id]) as Array<{ id: string }>;
      const identities = await manager.query(`SELECT user_id FROM identity.user_identities
        WHERE user_id = $1 AND provider = $2 AND provider_subject = $3
        FOR KEY SHARE`, [target.user_id, request.provider, target.provider_subject]) as
        Array<{ user_id: string }>;
      const activeSessions = await manager.query(`SELECT id FROM identity.sessions
        WHERE user_id = $1 AND session_kind = 'USER' AND revoked_at IS NULL
          AND idle_expires_at > clock_timestamp() AND absolute_expires_at > clock_timestamp()
        LIMIT 1`, [target.user_id]) as Array<{ id: string }>;
      if (!accounts.length || !identities.length || !activeSessions.length) {
        throw new Error('Sandbox moderator grant target is no longer eligible.');
      }

      const existingRoles = await manager.query(`SELECT role_code FROM identity.role_grants
        WHERE user_id = $1 AND role_code IN ('MODERATOR', 'ADMIN')`, [target.user_id]) as
        Array<{ role_code: string }>;
      if (existingRoles.length) return 'ALREADY_GRANTED';

      const inserted = await manager.query(`INSERT INTO identity.role_grants (user_id, role_code)
        VALUES ($1, 'MODERATOR') ON CONFLICT DO NOTHING RETURNING user_id`, [target.user_id]) as
        Array<{ user_id: string }>;
      if (!inserted.length) return 'ALREADY_GRANTED';

      await manager.query(`INSERT INTO integration.audit_logs
        (id, actor_id, action, resource_type, resource_id, reason, after_data)
        VALUES ($1, NULL, 'identity.role.granted', 'identity.user', $2, $3, $4::jsonb)`,
      [randomUUID(), target.user_id, request.reason, JSON.stringify({
        role: 'MODERATOR', operationId: request.operationId, requestHash,
        actorType: 'OWNER_APPROVED_SANDBOX_OPERATOR', operatorReference: request.operatorReference,
      })]);

      return 'GRANTED';
    });
  }
}
