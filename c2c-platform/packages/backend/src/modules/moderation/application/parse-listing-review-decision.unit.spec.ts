import { InvalidListingReviewDecisionInputError } from './listing-review-decision';
import { parseListingReviewDecision } from './parse-listing-review-decision';

describe('listing review decision parser', () => {
  it('trims the required reason and preserves the exact versioned decision', () => {
    expect(parseListingReviewDecision({ testData: true, listingVersion: '12',
      decision: 'APPROVED', reason: '  Content meets policy  ' })).toEqual({
      testData: true, listingVersion: '12', decision: 'APPROVED', reason: 'Content meets policy',
    });
  });

  it.each([
    null,
    [],
    { testData: false, listingVersion: '1', decision: 'APPROVED', reason: 'long enough reason' },
    { testData: true, listingVersion: '0', decision: 'APPROVED', reason: 'long enough reason' },
    { testData: true, listingVersion: '9223372036854775808', decision: 'APPROVED', reason: 'long enough reason' },
    { testData: true, listingVersion: '1', decision: 'PENDING_REVIEW', reason: 'long enough reason' },
    { testData: true, listingVersion: '1', decision: 'REJECTED', reason: '  short  ' },
    { testData: true, listingVersion: '1', decision: 'REJECTED', reason: ` ${'x'.repeat(1001)} ` },
    { testData: true, listingVersion: '1', decision: 'REJECTED', reason: 'valid reason', extra: true },
  ])('rejects malformed or out-of-policy input %#', value => {
    expect(() => parseListingReviewDecision(value)).toThrow(InvalidListingReviewDecisionInputError);
  });
});
