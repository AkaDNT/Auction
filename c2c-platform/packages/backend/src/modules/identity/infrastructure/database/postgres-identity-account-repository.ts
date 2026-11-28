import { randomUUID } from 'node:crypto';

import type { EntityManager } from 'typeorm';

import type { IdentityAccountRepository } from '../../application/ports/identity-account-repository';
import type { VerifiedExternalIdentity } from '../../application/ports/identity-token-verifier';
import type { IdentityAccount } from '../../application/ports/identity-account-repository';
import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';

export class PostgresIdentityAccountRepository implements IdentityAccountRepository {
  constructor(private readonly unitOfWork: TypeOrmUnitOfWork) {}

  resolve(externalIdentity: VerifiedExternalIdentity): Promise<IdentityAccount> {
    return this.unitOfWork.execute(async (manager) => {
      const existing = await findAccount(manager, externalIdentity);
      if (existing) {
        await updateEmailVerification(
          manager,
          existing.userId,
          externalIdentity.emailVerified,
        );
        return getAccount(manager, existing.userId);
      }

      const candidateUserId = randomUUID();
      await manager.query(
        `INSERT INTO identity.users (id, email_verified) VALUES ($1, $2)`,
        [candidateUserId, externalIdentity.emailVerified],
      );

      const inserted = await manager.query(
        `INSERT INTO identity.user_identities
           (id, user_id, provider, provider_subject)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (provider, provider_subject) DO NOTHING
         RETURNING user_id`,
        [
          randomUUID(),
          candidateUserId,
          externalIdentity.provider,
          externalIdentity.subject,
        ],
      ) as Array<{ user_id: string }>;

      if (inserted.length === 1) {
        await manager.query(
          `INSERT INTO identity.role_grants (user_id, role_code)
           VALUES ($1, 'USER')`,
          [candidateUserId],
        );
        return getAccount(manager, candidateUserId);
      }

      await manager.query(`DELETE FROM identity.users WHERE id = $1`, [candidateUserId]);
      const concurrentAccount = await findAccount(manager, externalIdentity);
      if (!concurrentAccount) {
        throw new Error('Concurrent identity account resolution lost its committed identity.');
      }
      await updateEmailVerification(
        manager,
        concurrentAccount.userId,
        externalIdentity.emailVerified,
      );
      return getAccount(manager, concurrentAccount.userId);
    });
  }
}

type AccountRow = {
  user_id: string;
  account_status: string;
  email_verified: boolean;
  roles: string[];
};

async function findAccount(
  manager: EntityManager,
  identity: VerifiedExternalIdentity,
): Promise<IdentityAccount | undefined> {
  const rows = await manager.query(
    `SELECT u.id AS user_id, u.account_status, u.email_verified,
            COALESCE(array_agg(r.role_code ORDER BY r.role_code)
              FILTER (WHERE r.role_code IS NOT NULL), '{}') AS roles
     FROM identity.user_identities i
     JOIN identity.users u ON u.id = i.user_id
     LEFT JOIN identity.role_grants r ON r.user_id = u.id
     WHERE i.provider = $1 AND i.provider_subject = $2
     GROUP BY u.id`,
    [identity.provider, identity.subject],
  ) as AccountRow[];
  return rows[0] ? mapAccount(rows[0]) : undefined;
}

async function getAccount(
  manager: EntityManager,
  userId: string,
): Promise<IdentityAccount> {
  const rows = await manager.query(
    `SELECT u.id AS user_id, u.account_status, u.email_verified,
            COALESCE(array_agg(r.role_code ORDER BY r.role_code)
              FILTER (WHERE r.role_code IS NOT NULL), '{}') AS roles
     FROM identity.users u
     LEFT JOIN identity.role_grants r ON r.user_id = u.id
     WHERE u.id = $1
     GROUP BY u.id`,
    [userId],
  ) as AccountRow[];
  if (!rows[0]) {
    throw new Error('Resolved identity account was not found.');
  }
  return mapAccount(rows[0]);
}

async function updateEmailVerification(
  manager: EntityManager,
  userId: string,
  emailVerified: boolean,
): Promise<void> {
  await manager.query(
    `UPDATE identity.users
     SET email_verified = $2,
         version = version + 1,
         updated_at = clock_timestamp()
     WHERE id = $1 AND email_verified IS DISTINCT FROM $2`,
    [userId, emailVerified],
  );
}

function mapAccount(row: AccountRow): IdentityAccount {
  if (row.account_status !== 'ACTIVE' && row.account_status !== 'SUSPENDED' &&
      row.account_status !== 'DEACTIVATED') {
    throw new Error('Identity account has an unsupported status.');
  }
  return {
    userId: row.user_id,
    accountStatus: row.account_status,
    emailVerified: row.email_verified,
    roles: row.roles,
  };
}
