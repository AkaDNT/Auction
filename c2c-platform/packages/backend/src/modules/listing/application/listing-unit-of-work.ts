import type { ListingTransaction } from './listing-transaction';

/** Runs Listing work and its eligibility reads in one database transaction. */
export interface ListingUnitOfWork {
  execute<T>(work: (transaction: ListingTransaction) => Promise<T>): Promise<T>;
}
