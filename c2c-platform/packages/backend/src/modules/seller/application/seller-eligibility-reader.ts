/**
 * Public read contract for a seller's current listing eligibility.
 * Listing transactions provide this capability only while their PostgreSQL
 * transaction is active, so the eligibility locks remain held through commit.
 */
export interface SellerEligibilityReader {
  isSellerEligible(userId: string): Promise<boolean>;
}
