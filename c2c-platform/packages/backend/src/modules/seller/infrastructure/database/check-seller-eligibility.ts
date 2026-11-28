import type { EntityManager } from 'typeorm';
import type { ReadAccountEligibility } from '../../../identity/infrastructure/database/read-account-eligibility';

export class CheckSellerEligibility {
  constructor(private readonly accounts: ReadAccountEligibility) {}
  async execute(manager: EntityManager, userId: string): Promise<boolean> {
    if (!manager.queryRunner?.isTransactionActive) throw new Error('Seller eligibility requires an active transaction.');
    if (!await this.accounts.execute(manager, userId)) return false;
    const profiles = await manager.query(`SELECT id FROM seller.seller_profiles WHERE user_id = $1 FOR SHARE`, [userId]) as Array<{ id: string }>;
    if (!profiles[0]) return false;
    const rows = await manager.query(`SELECT p.id FROM seller.seller_profiles p
      JOIN seller.seller_verifications v ON v.seller_id = p.id AND v.profile_version = p.current_profile_version
      WHERE p.id = $1 AND p.user_id = $2 AND p.status = 'APPROVED' AND v.decision = 'APPROVED'`, [profiles[0].id, userId]);
    return rows.length === 1;
  }
}
