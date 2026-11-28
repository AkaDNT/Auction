import type { EntityManager } from 'typeorm';

export class ReadAccountEligibility {
  async lockActiveAccounts(manager: EntityManager, userIds: readonly string[]): Promise<boolean> {
    if (!manager.queryRunner?.isTransactionActive) throw new Error('Account eligibility requires an active transaction.');
    const ids = [...new Set(userIds)].sort();
    const rows = await manager.query(`SELECT account_status FROM identity.users
      WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE`, [ids]) as Array<{ account_status: string }>;
    return rows.length === ids.length && rows.every(account => account.account_status === 'ACTIVE');
  }

  async execute(manager: EntityManager, userId: string): Promise<boolean> {
    if (!manager.queryRunner?.isTransactionActive) throw new Error('Account eligibility requires an active transaction.');
    const rows = await manager.query(`SELECT account_status, email_verified FROM identity.users WHERE id = $1 FOR SHARE`, [userId]) as
      Array<{ account_status: string; email_verified: boolean }>;
    return rows[0]?.account_status === 'ACTIVE' && rows[0].email_verified === true;
  }
}
