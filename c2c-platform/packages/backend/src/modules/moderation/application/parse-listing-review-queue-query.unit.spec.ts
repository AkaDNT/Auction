import { randomUUID } from 'node:crypto';
import { InvalidListingReviewQueueQueryError } from './listing-review-queue';
import {
  encodeListingReviewQueueCursor,
  parseListingReviewQueueQuery,
} from './parse-listing-review-queue-query';

describe('listing review queue query parser', () => {
  it('defaults page size and accepts an explicit supported page size', () => {
    expect(parseListingReviewQueueQuery({})).toEqual({ limit: 20 });
    expect(parseListingReviewQueueQuery({ limit: 50 })).toEqual({ limit: 50 });
  });

  it.each([0, -1, 1.5, 51, '20', Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid page size %s', (limit) => {
      expect(() => parseListingReviewQueueQuery({ limit })).toThrow(InvalidListingReviewQueueQueryError);
    },
  );

  it('round trips an opaque keyset cursor without losing PostgreSQL microsecond precision', () => {
    const cursor = { submittedAt: '2026-11-21T12:13:14.123456Z', listingId: randomUUID() };
    const encoded = encodeListingReviewQueueCursor(cursor);
    expect(parseListingReviewQueueQuery({ limit: 5, cursor: encoded })).toEqual({ limit: 5, cursor });
    expect(() => parseListingReviewQueueQuery({ limit: 5, cursor: cursor as unknown })).toThrow(
      InvalidListingReviewQueueQueryError,
    );
  });

  it.each(['?', 'e30', Buffer.from('v1|bad|nope').toString('base64url'),
    Buffer.from('v1|2026-11-21T12:13:14.123456Z|not-a-uuid').toString('base64url')])(
    'rejects malformed cursor %s', (cursor) => {
      expect(() => parseListingReviewQueueQuery({ cursor })).toThrow(InvalidListingReviewQueueQueryError);
    },
  );
});
