export type ListingModerationTarget = {
  sellerUserId: string;
  status: string;
  contentVersion: string;
  version: string;
};

export interface ListingModerationTransition {
  lock(listingId: string): Promise<ListingModerationTarget | null>;
  decide(listingId: string, contentVersion: string, decision: 'APPROVED' | 'REJECTED'): Promise<string | null>;
  suspend(listingId: string, version: string): Promise<string | null>;
}
