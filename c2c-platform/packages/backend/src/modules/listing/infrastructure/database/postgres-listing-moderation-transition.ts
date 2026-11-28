import type { EntityManager } from 'typeorm';
import type { ListingModerationTarget, ListingModerationTransition } from '../../application/listing-moderation-transition';

export function bindListingModerationTransition(manager: EntityManager): ListingModerationTransition {
  if (!manager.queryRunner?.isTransactionActive) {
    throw new Error('Listing moderation requires an active transaction.');
  }

  async function transition(listingId: string, from: string, to: string, version: string): Promise<string | null> {
    const fence = from === 'PENDING_REVIEW' ? 'current_version' : 'version';
    const [rows] = await manager.query(`
      UPDATE listing.listings SET status=$3, version=version+1, updated_at=clock_timestamp()
      WHERE id=$1 AND status=$2 AND ${fence}=$4 AND version<9223372036854775807
      RETURNING version::text AS version
    `, [listingId, from, to, version]) as [Array<{ version: string }>, number];
    return rows[0]?.version ?? null;
  }

  return {
    async lock(listingId) {
      const [row] = await manager.query(`
        SELECT seller_user_id AS "sellerUserId", status,
          current_version::text AS "contentVersion", version::text AS version
        FROM listing.listings WHERE id=$1 FOR NO KEY UPDATE
      `, [listingId]) as ListingModerationTarget[];
      return row ?? null;
    },
    decide: (listingId, contentVersion, decision) =>
      transition(listingId, 'PENDING_REVIEW', decision, contentVersion),
    suspend: (listingId, version) => transition(listingId, 'PUBLISHED', 'SUSPENDED', version),
  };
}
