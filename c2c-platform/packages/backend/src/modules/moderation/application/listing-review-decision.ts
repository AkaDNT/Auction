export type ListingReviewDecision = {
  testData: true;
  listingVersion: string;
  decision: 'APPROVED' | 'REJECTED';
  reason: string;
};

export type ListingReviewDecisionResult = {
  listingId: string;
  listingVersion: string;
  decision: 'APPROVED' | 'REJECTED';
  status: 'APPROVED' | 'REJECTED';
  version: string;
};

export type DecideListingReviewInput = {
  credential: string;
  csrfToken: string;
  origin: string;
  idempotencyKey: string;
  listingId: string;
  command: ListingReviewDecision;
  requestHash: string;
};

export interface ListingReviewDecisionStore {
  decide(input: DecideListingReviewInput): Promise<ListingReviewDecisionResult>;
}

export class InvalidListingReviewDecisionInputError extends Error {
  constructor() {
    super('The listing review decision input is invalid.');
    this.name = 'InvalidListingReviewDecisionInputError';
  }
}

export class ListingReviewDecisionForbiddenError extends Error {
  constructor() {
    super('The current session cannot review this listing.');
    this.name = 'ListingReviewDecisionForbiddenError';
  }
}

export class ListingReviewDecisionConflictError extends Error {
  constructor() {
    super('The listing review decision conflicts with the current state.');
    this.name = 'ListingReviewDecisionConflictError';
  }
}
