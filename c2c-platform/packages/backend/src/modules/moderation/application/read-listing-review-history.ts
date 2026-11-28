import {
  InvalidListingReviewHistoryInputError,
  type ListingReviewHistoryReader,
  type ListingReviewHistoryResult,
  type ReadListingReviewHistoryInput,
} from './listing-review-history';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ReadListingReviewHistory {
  constructor(private readonly reader: ListingReviewHistoryReader) {}

  execute(input: ReadListingReviewHistoryInput): Promise<ListingReviewHistoryResult> {
    if (!UUID.test(input.listingId)) throw new InvalidListingReviewHistoryInputError();
    return this.reader.readOwnHistory(input);
  }
}
