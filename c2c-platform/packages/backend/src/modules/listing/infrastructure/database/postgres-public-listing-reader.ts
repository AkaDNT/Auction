import type { DataSource } from 'typeorm';
import { PublicListingReadUnavailableError } from '../../application/public-listing-read';

import type {
  PublicListing,
  PublicListingPage,
  PublicListingPageQuery,
  PublicListingReadPort,
} from '../../application/public-listing-read';

const visiblePublications = `
  WITH decision_time AS MATERIALIZED (
    SELECT clock_timestamp() AS now
  ), visible_publications AS (
    SELECT p.id AS publication_id,
      p.published_at,
      v.title,
      v.description,
      v.category_code,
      v.condition_code,
      auction.current_price::text AS current_price,
      auction.status AS auction_status,
      auction.starts_at,
      auction.ends_at
    FROM listing.publications p
    JOIN listing.listings l
      ON l.id = p.listing_id
      AND l.seller_user_id = p.seller_user_id
    JOIN listing.listing_versions v
      ON v.listing_id = p.listing_id
      AND v.version = p.listing_version
      AND v.version = l.current_version
      AND v.submitted_at IS NOT NULL
    JOIN moderation.listing_reviews review
      ON review.listing_id = p.listing_id
      AND review.listing_version = p.listing_version
      AND review.subject_user_id = p.seller_user_id
      AND review.reviewer_id <> review.subject_user_id
      AND review.decision = 'APPROVED'
    JOIN listing.media_manifests manifest
      ON manifest.listing_id = p.listing_id
      AND manifest.listing_version = p.listing_version
      AND manifest.owner_user_id = p.seller_user_id
      AND manifest.state = 'SUBMITTED'
      AND manifest.is_current = true
      AND manifest.submitted_at = v.submitted_at
    JOIN seller.seller_profiles seller
      ON seller.id = l.seller_id
      AND seller.user_id = p.seller_user_id
      AND seller.status = 'APPROVED'
      AND seller.suspension_epoch = p.seller_profile_epoch
    JOIN seller.seller_verifications seller_review
      ON seller_review.seller_id = seller.id
      AND seller_review.profile_version = seller.current_profile_version
      AND seller_review.reviewer_id <> seller.user_id
      AND seller_review.decision = 'APPROVED'
    JOIN identity.users account
      ON account.id = seller.user_id
      AND account.account_status = 'ACTIVE'
      AND account.email_verified = true
      AND account.suspension_epoch = p.seller_account_epoch
    JOIN auction.auctions auction
      ON auction.id = p.auction_id
      AND auction.listing_id = p.listing_id
      AND auction.listing_version = p.listing_version
      AND auction.seller_user_id = p.seller_user_id
      AND auction.status IN ('SCHEDULED', 'LIVE')
      AND auction.seller_account_epoch = p.seller_account_epoch
      AND auction.seller_profile_epoch = p.seller_profile_epoch
    JOIN entitlement.entitlement_usages usage
      ON usage.publication_id = p.id
    JOIN entitlement.entitlements entitlement
      ON entitlement.id = usage.entitlement_id
      AND entitlement.seller_id = seller.id
      AND entitlement.listing_id = p.listing_id
      AND entitlement.auction_id = p.auction_id
      AND entitlement.blocked_at IS NULL
      AND usage.consumed_at >= entitlement.granted_at
      AND usage.consumed_at < entitlement.expires_at
    JOIN billing.service_orders service_order
      ON service_order.id = entitlement.order_id
      AND service_order.seller_id = seller.id
      AND service_order.listing_id = p.listing_id
      AND service_order.auction_id = p.auction_id
      AND service_order.application_state = 'PAID'
    CROSS JOIN decision_time
    WHERE l.status = 'PUBLISHED'
      AND p.hidden_at IS NULL
      AND p.published_at <= decision_time.now
      AND p.published_at < auction.starts_at
      AND auction.ends_at > decision_time.now
  )
`;

const publicProjection = `SELECT publication_id::text AS "publicationId",
    title,
    description,
    category_code AS "categoryCode",
    condition_code AS "conditionCode",
    current_price AS "currentPrice",
    auction_status AS "auctionStatus",
    to_char(starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "startsAt",
    to_char(ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "endsAt",
    to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "publishedAt"
  FROM visible_publications`;

export class PostgresPublicListingReader implements PublicListingReadPort {
  constructor(private readonly dataSource: DataSource) {}

  private async query(sql: string, parameters: unknown[]): Promise<PublicListing[]> {
    if (!this.dataSource.isInitialized) throw new PublicListingReadUnavailableError();
    try {
      return await this.dataSource.query<PublicListing[]>(sql, parameters);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (typeof code === 'string' && (/^08[A-Z0-9]{3}$/.test(code) ||
        ['57P01', '57P02', '57P03', '53300', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE'].includes(code))) {
        throw new PublicListingReadUnavailableError('Public listing database unavailable.', { cause: error });
      }
      throw error;
    }
  }

  async findVisibleByPublicationId(publicationId: string): Promise<PublicListing | null> {
    const rows = await this.query(
      `${visiblePublications} ${publicProjection} WHERE publication_id = $1::uuid`,
      [publicationId],
    );
    return rows[0] ?? null;
  }

  async findVisiblePage(query: PublicListingPageQuery): Promise<PublicListingPage> {
    const parameters: unknown[] = [
      query.filters.category ?? null,
      query.filters.condition ?? null,
      query.filters.minPrice ?? null,
      query.filters.maxPrice ?? null,
      query.after?.publishedAt ?? null,
      query.after?.publicationId ?? null,
      query.limit + 1,
    ];
    const rows = await this.query(
      `${visiblePublications}
        SELECT publication_id::text AS "publicationId",
          title,
          description,
          category_code AS "categoryCode",
          condition_code AS "conditionCode",
          current_price AS "currentPrice",
          auction_status AS "auctionStatus",
          to_char(starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "startsAt",
          to_char(ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "endsAt",
          to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "publishedAt"
        FROM visible_publications
        WHERE ($1::text IS NULL OR category_code = $1)
          AND ($2::text IS NULL OR condition_code = $2)
          AND ($3::bigint IS NULL OR current_price::bigint >= $3::bigint)
          AND ($4::bigint IS NULL OR current_price::bigint <= $4::bigint)
          AND ($5::timestamptz IS NULL OR (published_at, publication_id) < ($5::timestamptz, $6::uuid))
        ORDER BY published_at DESC, publication_id DESC
        LIMIT $7::integer`,
      parameters,
    );
    const hasMore = rows.length > query.limit;
    return { items: rows.slice(0, query.limit), hasMore };
  }
}
