import type {
  ListingReviewQueueReader,
  ReadListingReviewQueueInput,
} from './listing-review-queue';
import { parseListingReviewQueueQuery } from './parse-listing-review-queue-query';

export class ReadListingReviewQueue {
  constructor(private readonly reader: ListingReviewQueueReader) {}

  execute(input: ReadListingReviewQueueInput) {
    const query = parseListingReviewQueueQuery({ limit: input.limit, cursor: input.cursor });
    return this.reader.readPage({
      credential: input.credential,
      csrfToken: input.csrfToken,
      origin: input.origin,
      query,
    });
  }
}
