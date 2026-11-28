import { createHash } from 'node:crypto';
import {
  InvalidListingReviewDecisionInputError,
  type ListingReviewDecisionStore,
  type ListingReviewDecisionResult,
} from './listing-review-decision';
import { parseListingReviewDecision } from './parse-listing-review-decision';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class DecideListingReview {
  constructor(private readonly store: ListingReviewDecisionStore) {}

  execute(input: {
    credential: string;
    csrfToken: string;
    origin: string;
    idempotencyKey: string;
    listingId: string;
    command: unknown;
  }): Promise<ListingReviewDecisionResult> {
    if (!UUID.test(input.idempotencyKey) || !UUID.test(input.listingId)) {
      throw new InvalidListingReviewDecisionInputError();
    }
    const command = parseListingReviewDecision(input.command);
    const requestHash = createHash('sha256')
      .update(JSON.stringify({ listingId: input.listingId, ...command }))
      .digest('hex');
    return this.store.decide({ ...input, command, requestHash });
  }
}
