import {
  InvalidListingReviewQueueQueryError,
  type ListingReviewQueueCursor,
  type ListingReviewQueueQuery,
} from './listing-review-queue';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UTC_MICROSECOND_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export function parseListingReviewQueueQuery(input: {
  limit?: unknown;
  cursor?: unknown;
}): ListingReviewQueueQuery {
  const limit = input.limit === undefined ? DEFAULT_LIMIT : input.limit;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new InvalidListingReviewQueueQueryError();
  }

  if (input.cursor === undefined) return { limit };
  if (typeof input.cursor !== 'string' || input.cursor.length < 1 || input.cursor.length > 512 ||
      !/^[A-Za-z0-9_-]+$/.test(input.cursor)) {
    throw new InvalidListingReviewQueueQueryError();
  }

  const decoded = Buffer.from(input.cursor, 'base64url').toString('utf8');
  if (Buffer.from(decoded, 'utf8').toString('base64url') !== input.cursor) {
    throw new InvalidListingReviewQueueQueryError();
  }
  const match = /^v1\|([^|]+)\|([^|]+)$/.exec(decoded);
  if (!match || !UTC_MICROSECOND_TIMESTAMP.test(match[1]!) || !Number.isFinite(Date.parse(match[1]!)) ||
      !UUID.test(match[2]!)) {
    throw new InvalidListingReviewQueueQueryError();
  }

  const cursor: ListingReviewQueueCursor = {
    submittedAt: match[1]!,
    listingId: match[2]!.toLowerCase(),
  };
  return { limit, cursor };
}

export function encodeListingReviewQueueCursor(cursor: ListingReviewQueueCursor): string {
  return Buffer.from(`v1|${cursor.submittedAt}|${cursor.listingId}`, 'utf8').toString('base64url');
}
