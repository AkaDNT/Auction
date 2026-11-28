import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { AuthorizeSessionCommand } from '../../../identity/infrastructure/database/authorize-session-command';
import { PostgresPermissionReader } from '../../../identity/infrastructure/database/postgres-permission-reader';
import {
  ListingReviewForbiddenError,
  type ListingReviewQueuePage,
  type ListingReviewQueueReader,
} from '../../application/listing-review-queue';
import { encodeListingReviewQueueCursor } from '../../application/parse-listing-review-queue-query';

type QueueRow = {
  listing_id: string;
  version: string;
  submitted_at: string;
  title: string;
  category_code: string;
  condition_code: string;
};

export class PostgresListingReviewQueueReader implements ListingReviewQueueReader {
  constructor(
    private readonly uow: TypeOrmUnitOfWork,
    private readonly authorizer: AuthorizeSessionCommand,
    private readonly permissions: PostgresPermissionReader,
    private readonly origin: string,
  ) {}

  readPage(input: Parameters<ListingReviewQueueReader['readPage']>[0]): Promise<ListingReviewQueuePage> {
    return this.uow.execute(async manager => {
      const reviewerId = await this.authorizer.executePrivileged(
        manager, input.credential, input.origin, input.csrfToken, this.origin,
      );
      const permissions = await this.permissions.readForAccount(manager, reviewerId);
      if (!permissions.includes('listing.review')) throw new ListingReviewForbiddenError();

      const cursorAt = input.query.cursor?.submittedAt ?? null;
      const cursorId = input.query.cursor?.listingId ?? null;
      const rows = await manager.query(`
        SELECT l.id::text AS listing_id, v.version::text AS version,
          to_char(v.submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS submitted_at,
          v.title, v.category_code, v.condition_code
        FROM listing.listings l
        JOIN listing.listing_versions v
          ON v.listing_id = l.id AND v.version = l.current_version
        WHERE l.status = 'PENDING_REVIEW'
          AND v.submitted_at IS NOT NULL
          AND ($1::timestamptz IS NULL OR (v.submitted_at, l.id) > ($1::timestamptz, $2::uuid))
          AND l.seller_user_id <> $4::uuid
        ORDER BY v.submitted_at ASC, l.id ASC
        LIMIT $3
      `, [cursorAt, cursorId, input.query.limit + 1, reviewerId]) as QueueRow[];

      const hasNextPage = rows.length > input.query.limit;
      const pageRows = hasNextPage ? rows.slice(0, input.query.limit) : rows;
      const items = pageRows.map(row => ({
        listingId: row.listing_id,
        version: row.version,
        submittedAt: row.submitted_at,
        title: row.title,
        categoryCode: row.category_code,
        conditionCode: row.condition_code,
      }));
      const last = pageRows.at(-1);
      return {
        items,
        nextCursor: hasNextPage && last
          ? encodeListingReviewQueueCursor({ submittedAt: last.submitted_at, listingId: last.listing_id })
          : null,
      };
    });
  }
}
