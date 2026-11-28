import type { EntityManager } from 'typeorm';
import { IdentityAccountNotActiveError } from '../../application/errors/identity-account.errors';

export class PostgresPermissionReader {
  async readForAccount(manager: EntityManager, userId: string): Promise<string[]> {
    if (!manager.queryRunner?.isTransactionActive) {
      throw new Error('Permission resolution requires an active transaction.');
    }
    const accounts = await manager.query(
      'SELECT account_status FROM identity.users WHERE id = $1 FOR SHARE', [userId],
    ) as Array<{ account_status: string }>;
    if (accounts[0]?.account_status !== 'ACTIVE') {
      throw new IdentityAccountNotActiveError();
    }
    const grants = await manager.query(
      `SELECT role_code FROM identity.role_grants
       WHERE user_id = $1 ORDER BY role_code FOR SHARE`, [userId],
    ) as Array<{ role_code: string }>;
    if (grants.length === 0) return [];
    const rows = await manager.query(
      `SELECT DISTINCT permission_code FROM identity.role_permissions
       WHERE role_code = ANY($1::text[]) ORDER BY permission_code`, [grants.map(({ role_code }) => role_code)],
    ) as Array<{ permission_code: string }>;
    return rows.map((row) => row.permission_code);
  }
}
