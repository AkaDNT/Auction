import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import type { EntityManager } from 'typeorm';
import { AuthorizeSessionCommand } from '../../../identity/infrastructure/database/authorize-session-command';
import { PostgresPermissionReader } from '../../../identity/infrastructure/database/postgres-permission-reader';
import {
  ListingReviewPreviewForbiddenError,
  ListingReviewPreviewNotFoundError,
  ListingReviewPreviewUnavailableError,
  type ListingReviewPreviewObjectReference,
  type ListingReviewPreviewReader,
  type ListingReviewPreviewSnapshot,
  type ReadListingReviewPreviewInput,
} from '../../application/listing-review-preview';

type ListingRow = {
  seller_user_id: string;
  listing_version: string;
  manifest_id: string;
  manifest_revision: string;
  submitted_at: string;
  title: string;
  description: string;
  category_code: string;
  condition_code: string;
};

type ImageRow = {
  asset_id: string;
  position: number;
  asset_state: string;
  variant: string;
  object_bucket: string;
  object_key: string;
  object_version_id: string;
};

export class PostgresListingReviewPreviewReader implements ListingReviewPreviewReader {
  constructor(
    private readonly uow: TypeOrmUnitOfWork,
    private readonly authorizer: AuthorizeSessionCommand,
    private readonly permissions: PostgresPermissionReader,
    private readonly origin: string,
  ) {}

  readSnapshot(input: ReadListingReviewPreviewInput): Promise<ListingReviewPreviewSnapshot> {
    return this.uow.execute(async manager => {
      const reviewerId = await this.authorizeReviewer(manager, input);
      const rows = await manager.query(`
        SELECT l.seller_user_id, v.version::text AS listing_version,
          m.id AS manifest_id, m.revision::text AS manifest_revision,
          to_char(v.submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS submitted_at,
          v.title, v.description, v.category_code, v.condition_code
        FROM listing.listings l
        JOIN listing.listing_versions v ON v.listing_id=l.id AND v.version=l.current_version
        JOIN listing.media_manifests m ON m.listing_id=l.id AND m.listing_version=v.version
          AND m.is_current=true AND m.state='SUBMITTED'
        WHERE l.id=$1 AND l.status='PENDING_REVIEW' AND l.current_version=$2
          AND v.submitted_at IS NOT NULL
      `, [input.listingId, input.version]) as ListingRow[];
      const listing = rows[0];
      if (!listing) throw new ListingReviewPreviewNotFoundError();
      if (listing.seller_user_id === reviewerId) throw new ListingReviewPreviewForbiddenError();

      const imageRows = await manager.query(`
        SELECT i.asset_id, i.position, a.state AS asset_state, v.variant,
          v.object_bucket, v.object_key, v.object_version_id
        FROM listing.media_manifest_items i
        JOIN listing.media_assets a ON a.id=i.asset_id AND a.listing_id=i.listing_id
          AND a.owner_user_id=i.owner_user_id
        JOIN listing.media_asset_variants v ON v.asset_id=a.id
        WHERE i.manifest_id=$1
        ORDER BY i.position, CASE v.variant WHEN 'THUMBNAIL' THEN 0 WHEN 'DETAIL' THEN 1 ELSE 2 END
      `, [listing.manifest_id]) as ImageRow[];
      const images = this.mapImages(imageRows);
      if (!images) throw new ListingReviewPreviewUnavailableError();

      return {
        listingId: input.listingId,
        listingVersion: listing.listing_version,
        manifestId: listing.manifest_id,
        manifestRevision: listing.manifest_revision,
        submittedAt: listing.submitted_at,
        title: listing.title,
        description: listing.description,
        categoryCode: listing.category_code,
        conditionCode: listing.condition_code,
        images,
      };
    });
  }

  assertSnapshotCurrent(input: ReadListingReviewPreviewInput, snapshot: ListingReviewPreviewSnapshot): Promise<void> {
    return this.uow.execute(async manager => {
      const reviewerId = await this.authorizeReviewer(manager, input);
      const rows = await manager.query(`
        SELECT l.seller_user_id
        FROM listing.listings l
        JOIN listing.media_manifests m ON m.listing_id=l.id AND m.listing_version=l.current_version
          AND m.id=$3 AND m.revision=$4 AND m.state='SUBMITTED' AND m.is_current=true
        WHERE l.id=$1 AND l.status='PENDING_REVIEW' AND l.current_version=$2
      `, [input.listingId, input.version, snapshot.manifestId, snapshot.manifestRevision]) as
        Array<{ seller_user_id: string }>;
      if (!rows[0]) throw new ListingReviewPreviewNotFoundError();
      if (rows[0].seller_user_id === reviewerId) throw new ListingReviewPreviewForbiddenError();
    });
  }

  private async authorizeReviewer(manager: EntityManager, input: ReadListingReviewPreviewInput): Promise<string> {
    const reviewerId = await this.authorizer.executePrivileged(
      manager, input.credential, input.origin, input.csrfToken, this.origin,
    );
    const permissions = await this.permissions.readForAccount(manager, reviewerId);
    if (!permissions.includes('listing.review')) throw new ListingReviewPreviewForbiddenError();
    return reviewerId;
  }

  private mapImages(rows: ImageRow[]): ListingReviewPreviewSnapshot['images'] | null {
    if (rows.length < 2 || rows.length > 16) return null;
    const byAsset = new Map<string, {
      position: number;
      thumbnail?: ListingReviewPreviewObjectReference;
      detail?: ListingReviewPreviewObjectReference;
    }>();
    for (const row of rows) {
      if (row.asset_state !== 'READY' || !row.object_bucket.trim() || !row.object_key.trim() ||
          !row.object_version_id.trim() || row.object_version_id === 'null') return null;
      const item = byAsset.get(row.asset_id) ?? { position: row.position };
      const reference = {
        bucket: row.object_bucket,
        key: row.object_key,
        versionId: row.object_version_id,
      };
      if (row.variant === 'THUMBNAIL' && !item.thumbnail) item.thumbnail = reference;
      else if (row.variant === 'DETAIL' && !item.detail) item.detail = reference;
      else return null;
      byAsset.set(row.asset_id, item);
    }
    if (byAsset.size < 1 || byAsset.size > 8) return null;
    const images = [...byAsset.entries()].map(([assetId, item]) => ({
      assetId,
      position: item.position,
      thumbnail: item.thumbnail,
      detail: item.detail,
    }));
    if (images.some(item => !item.thumbnail || !item.detail)) return null;
    return images as ListingReviewPreviewSnapshot['images'];
  }
}
