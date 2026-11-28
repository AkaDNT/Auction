import { InvalidListingReviewDecisionInputError } from './listing-review-decision';

import type { ListingReviewDecision } from './listing-review-decision';

const POSITIVE_BIGINT = /^[1-9][0-9]{0,18}$/;
const POSTGRES_BIGINT_MAX = 9_223_372_036_854_775_807n;

export function parseListingReviewDecision(body: unknown): ListingReviewDecision {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new InvalidListingReviewDecisionInputError();
  }
  const value = body as Record<string, unknown>;
  if (Object.keys(value).length !== 4 ||
      !['testData', 'listingVersion', 'decision', 'reason'].every(key => Object.hasOwn(value, key)) ||
      value.testData !== true || typeof value.listingVersion !== 'string' ||
      !POSITIVE_BIGINT.test(value.listingVersion) || BigInt(value.listingVersion) > POSTGRES_BIGINT_MAX ||
      (value.decision !== 'APPROVED' && value.decision !== 'REJECTED') || typeof value.reason !== 'string') {
    throw new InvalidListingReviewDecisionInputError();
  }
  const reason = value.reason.trim();
  const reasonLength = [...reason].length;
  if (reasonLength < 10 || reasonLength > 1_000) throw new InvalidListingReviewDecisionInputError();
  return {
    testData: true,
    listingVersion: value.listingVersion,
    decision: value.decision,
    reason,
  };
}
