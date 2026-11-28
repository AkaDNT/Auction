export type ListingReviewQueueCursor = {
  submittedAt: string;
  listingId: string;
};

export type ListingReviewQueueQuery = {
  limit: number;
  cursor?: ListingReviewQueueCursor;
};

export type ListingReviewQueueItem = {
  listingId: string;
  version: string;
  submittedAt: string;
  title: string;
  categoryCode: string;
  conditionCode: string;
};

export type ListingReviewQueuePage = {
  items: ListingReviewQueueItem[];
  nextCursor: string | null;
};

export type ReadListingReviewQueueInput = {
  credential: string;
  csrfToken: string;
  origin: string;
  limit?: unknown;
  cursor?: unknown;
};

export interface ListingReviewQueueReader {
  readPage(input: {
    credential: string;
    csrfToken: string;
    origin: string;
    query: ListingReviewQueueQuery;
  }): Promise<ListingReviewQueuePage>;
}

export class ListingReviewForbiddenError extends Error {
  constructor() {
    super('The current session cannot read the listing review queue.');
    this.name = 'ListingReviewForbiddenError';
  }
}

export class InvalidListingReviewQueueQueryError extends Error {
  constructor() {
    super('The listing review queue query is invalid.');
    this.name = 'InvalidListingReviewQueueQueryError';
  }
}
