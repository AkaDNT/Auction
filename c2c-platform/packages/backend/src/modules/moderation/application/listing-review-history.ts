export type ListingReviewHistoryItem = {
  listingVersion: string;
  decision: 'APPROVED' | 'REJECTED';
  reason: string;
  decidedAt: string;
};

export type ListingReviewHistoryResult = {
  listingId: string;
  items: ListingReviewHistoryItem[];
};

export type ReadListingReviewHistoryInput = {
  credential: string;
  csrfToken: string;
  origin: string;
  listingId: string;
};

export interface ListingReviewHistoryReader {
  readOwnHistory(input: ReadListingReviewHistoryInput): Promise<ListingReviewHistoryResult>;
}

export class InvalidListingReviewHistoryInputError extends Error {
  readonly code = 'INVALID_LISTING_REVIEW_HISTORY_INPUT';
  constructor() { super('Listing review history input is invalid.'); this.name = 'InvalidListingReviewHistoryInputError'; }
}

export class ListingReviewHistoryNotFoundError extends Error {
  readonly code = 'LISTING_REVIEW_HISTORY_NOT_FOUND';
  constructor() { super('Listing review history is not available.'); this.name = 'ListingReviewHistoryNotFoundError'; }
}
