import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { AuthorizeSessionCommand } from '../../../identity/infrastructure/database/authorize-session-command';
import {
  ListingReviewHistoryNotFoundError,
  type ListingReviewHistoryReader,
  type ListingReviewHistoryResult,
  type ReadListingReviewHistoryInput,
} from '../../application/listing-review-history';

type ReviewHistoryRow = {
  listing_version: string;
  decision: 'APPROVED' | 'REJECTED';
  reason: string;
  decided_at: string;
};

export class PostgresListingReviewHistoryReader implements ListingReviewHistoryReader {
  constructor(
    private readonly uow: TypeOrmUnitOfWork,
    private readonly authorizer: AuthorizeSessionCommand,
    private readonly origin: string,
  ) {}

  readOwnHistory(input: ReadListingReviewHistoryInput): Promise<ListingReviewHistoryResult> {
    return this.uow.execute(async manager => {
      const ownerId = await this.authorizer.execute(
        manager, input.credential, input.origin, input.csrfToken, this.origin,
      );
      const listings = await manager.query(`
        SELECT id FROM listing.listings WHERE id=$1 AND seller_user_id=$2
      `, [input.listingId, ownerId]) as Array<{ id: string }>;
      if (!listings[0]) throw new ListingReviewHistoryNotFoundError();

      const rows = await manager.query(`
        SELECT listing_version::text AS listing_version, decision, reason,
          to_char(decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS decided_at
        FROM moderation.listing_reviews
        WHERE listing_id=$1 AND subject_user_id=$2
        ORDER BY listing_version DESC
        LIMIT 50
      `, [input.listingId, ownerId]) as ReviewHistoryRow[];

      return {
        listingId: input.listingId,
        items: rows.map(row => ({ listingVersion: row.listing_version, decision: row.decision,
          reason: row.reason, decidedAt: row.decided_at })),
      };
    });
  }
}
