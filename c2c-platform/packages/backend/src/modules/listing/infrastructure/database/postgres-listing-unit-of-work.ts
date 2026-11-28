import type { EntityManager } from 'typeorm';

import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import type { ListingTransaction } from '../../application/listing-transaction';
import type { ListingUnitOfWork } from '../../application/listing-unit-of-work';
import { AuthorizeSessionCommand } from '../../../identity/infrastructure/database/authorize-session-command';
import { CommandJournal } from '../../../integration/infrastructure/database/command-journal';
import { randomUUID } from 'node:crypto';
import { InvalidListingInputError } from '../../application/parse-listing-command';
import type { CreateListingDraftInput } from '../../application/parse-listing-command';
import type { CreateListingDraftResult } from '../../application/create-listing-draft';
import type { OwnListingPage, OwnListingsCursor } from '../../application/list-own-listings';
import { encodeOwnListingsCursor } from '../../application/list-own-listings';
import { CommandConflictError } from '../../../integration/infrastructure/database/command-journal';
import { ListingCommandConflictError } from '../../application/listing-command.errors';
import type { EditListingDraftInput } from '../../application/parse-listing-command';
import type { EditListingDraftResult } from '../../application/edit-listing-draft';
import type { ReserveListingUploadInput } from '../../application/parse-listing-command';
import type { ListingUploadReservation, ListingUploadSigningDetails } from '../../application/reserve-listing-upload';
import { ListingUploadQuotaExceededError } from '../../application/reserve-listing-upload';
import { ListingNotFoundError } from '../../application/listing-command.errors';
import type { SetListingMediaInput } from '../../application/parse-listing-command';
import type { SetListingMediaResult } from '../../application/set-listing-media';
import type { OwnListingMediaSnapshot } from '../../application/read-own-listing-media';
import type { OwnListingUploadStatusesSnapshot } from '../../application/read-own-listing-upload-statuses';
import type { CancelListingUploadResult } from '../../application/cancel-listing-upload';
import type { SubmitListingForReviewInput } from '../../application/parse-listing-command';
import type { SubmitListingForReviewResult } from '../../application/submit-listing-for-review';

export class PostgresListingUnitOfWork implements ListingUnitOfWork {
  constructor(
    private readonly unitOfWork: TypeOrmUnitOfWork,
    private readonly checkSellerEligibility: (manager: EntityManager, userId: string) => Promise<boolean>,
    private readonly checkAccountActive: (manager: EntityManager, userId: string) => Promise<boolean>,
  ) {}

  execute<T>(work: (transaction: ListingTransaction) => Promise<T>): Promise<T> {
    return this.unitOfWork.execute(manager => work({
      isSellerEligible: async userId => {
        if (!manager.queryRunner?.isTransactionActive) {
          throw new Error('Seller eligibility requires an active Listing transaction.');
        }
        return this.checkSellerEligibility(manager, userId);
      },
      isAccountActive: async userId => {
        if (!manager.queryRunner?.isTransactionActive) throw new Error('Account check requires an active Listing transaction.');
        return this.checkAccountActive(manager, userId);
      },
      owner: credential => new AuthorizeSessionCommand().owner(manager, credential),
      authorize: (credential, origin, csrf, configuredOrigin) =>
        new AuthorizeSessionCommand().execute(manager, credential, origin, csrf, configuredOrigin),
      reserveCommand: async (actorId, operation, key, hash) => {
        try { return await new CommandJournal().reserve(manager, actorId, operation, key, hash); }
        catch (error) { if (error instanceof CommandConflictError) throw new ListingCommandConflictError(); throw error; }
      },
      createDraft: (actorId, input) => this.createDraft(manager, actorId, input),
      completeCommand: (actorId, operation, key, resourceId, result, resourceType) =>
        new CommandJournal().complete(manager, actorId, operation, key, resourceId, result,
          resourceType ?? 'listing.listing'),
      listOwnListings: (actorId, limit, cursor) => this.listOwnListings(manager, actorId, limit, cursor),
      isListingOwner: async (actorId, listingId) => {
        const rows = await manager.query(
          'SELECT 1 FROM listing.listings WHERE id=$1 AND seller_user_id=$2', [listingId, actorId],
        );
        return rows.length === 1;
      },
      editDraft: (actorId, listingId, input) => this.editDraft(manager, actorId, listingId, input),
      submitListingForReview: (actorId, listingId, input) =>
        this.submitListingForReview(manager, actorId, listingId, input),
      lockUploadQuota: actorId => this.lockUploadQuota(manager, actorId),
      reserveUploadIntent: (actorId, listingId, input, quarantineBucket) =>
        this.reserveUploadIntent(manager, actorId, listingId, input, quarantineBucket),
      readUploadSigningDetails: (actorId, intentId) => this.readUploadSigningDetails(manager, actorId, intentId),
      setListingMedia: (actorId, listingId, input) => this.setListingMedia(manager, actorId, listingId, input),
      readOwnListingMedia: (actorId, listingId) => this.readOwnListingMedia(manager, actorId, listingId),
      readOwnListingUploadStatuses: (actorId, listingId) =>
        this.readOwnListingUploadStatuses(manager, actorId, listingId),
      cancelListingUpload: (actorId, listingId, intentId) =>
        this.cancelListingUpload(manager, actorId, listingId, intentId),
    }));
  }

  private async lockUploadQuota(manager: EntityManager, actorId: string): Promise<void> {
    this.requireActiveTransaction(manager, 'Upload quota lock');
    await manager.query(`INSERT INTO listing.media_owner_quotas(owner_user_id)
      VALUES($1) ON CONFLICT(owner_user_id) DO NOTHING`, [actorId]);
    await manager.query(`SELECT owner_user_id FROM listing.media_owner_quotas
      WHERE owner_user_id=$1 FOR NO KEY UPDATE`, [actorId]);
  }

  private async reserveUploadIntent(manager: EntityManager, actorId: string, listingId: string,
    input: ReserveListingUploadInput, quarantineBucket: string): Promise<ListingUploadReservation> {
    this.requireActiveTransaction(manager, 'Upload reservation');
    const revision = BigInt(input.expectedManifestRevision);
    if (revision > 9_223_372_036_854_775_807n || !quarantineBucket.trim()) throw new InvalidListingInputError();

    const quotaRows: Array<{ count: string }> = await manager.query(`SELECT count(*)::text AS count
      FROM listing.media_upload_intents
      WHERE owner_user_id=$1 AND created_at > clock_timestamp() - interval '1 hour'`, [actorId]);
    if (Number(quotaRows[0]?.count ?? '0') >= 32) throw new ListingUploadQuotaExceededError();

    const [listing] = await manager.query(`SELECT status,version::text AS version,current_version::text AS current_version
      FROM listing.listings WHERE id=$1 AND seller_user_id=$2 FOR NO KEY UPDATE`, [listingId, actorId]) as
      Array<{ status: string; version: string; current_version: string }>;
    if (!listing) throw new ListingNotFoundError();
    if (!['DRAFT', 'REJECTED'].includes(listing.status) || listing.version !== input.expectedVersion) {
      throw new ListingCommandConflictError();
    }
    const activeAuctions = await manager.query(`SELECT 1 FROM auction.auctions
      WHERE listing_id=$1 AND status IN ('SCHEDULED','LIVE','SUSPENDED') LIMIT 1`, [listingId]);
    if (activeAuctions.length > 0) throw new ListingCommandConflictError();

    const [manifest] = await manager.query(`SELECT id,revision::text AS revision,state
      FROM listing.media_manifests
      WHERE listing_id=$1 AND listing_version=$2 AND is_current=true FOR NO KEY UPDATE`,
    [listingId, listing.current_version]) as Array<{ id: string; revision: string; state: string }>;
    if (!manifest) throw new ListingCommandConflictError();
    if (manifest.revision !== input.expectedManifestRevision) throw new ListingCommandConflictError();
    if (manifest.state !== 'DRAFT') throw new ListingCommandConflictError();

    const [slotCounts] = await manager.query(`SELECT
      (SELECT count(*)::int FROM listing.media_manifest_items WHERE manifest_id=$1) AS selected_count,
      (SELECT count(*)::int FROM listing.media_upload_intents i
       LEFT JOIN listing.media_assets a ON a.upload_intent_id=i.id
       WHERE i.manifest_id=$1 AND (
         i.state IN ('RESERVED', 'RECONCILIATION_PENDING') OR
         (i.state='ADMITTED' AND i.processing_deadline > clock_timestamp()
          AND a.state IN ('PENDING','PROCESSING'))
       )) AS reservation_count`, [manifest.id]) as Array<{ selected_count: number; reservation_count: number }>;
    if ((slotCounts?.selected_count ?? 0) + (slotCounts?.reservation_count ?? 0) >= 8) {
      throw new ListingCommandConflictError();
    }

    const [assetCounts] = await manager.query(`SELECT
      (SELECT count(*)::int FROM listing.media_assets a
       WHERE a.listing_id=$1 AND NOT EXISTS (
         SELECT 1 FROM listing.media_manifest_items i
         JOIN listing.media_manifests m ON m.id=i.manifest_id
         WHERE i.asset_id=a.id AND m.state='SUBMITTED'
       )) AS unsubmitted_asset_count,
      (SELECT count(*)::int FROM listing.media_upload_intents i
       LEFT JOIN listing.media_assets a ON a.upload_intent_id=i.id
       WHERE i.listing_id=$1 AND a.id IS NULL
         AND (i.state IN ('RESERVED', 'RECONCILIATION_PENDING') OR
              i.state = 'ADMITTED')) AS active_intent_count`,
    [listingId]) as Array<{ unsubmitted_asset_count: number; active_intent_count: number }>;
    if ((assetCounts?.unsubmitted_asset_count ?? 0) + (assetCounts?.active_intent_count ?? 0) >= 32) {
      throw new ListingCommandConflictError();
    }

    const intentId = randomUUID();
    const objectKey = `quarantine/${actorId}/${listingId}/${intentId}`;
    const [row] = await manager.query(`INSERT INTO listing.media_upload_intents
      (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
       quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'RESERVED',clock_timestamp()+interval '15 minutes')
      RETURNING expires_at::text AS expires_at`,
    [intentId, actorId, listingId, listing.current_version, manifest.id, manifest.revision,
      quarantineBucket, objectKey, input.sizeBytes, input.contentType, input.sha256]) as Array<{ expires_at: string }>;
    if (!row) throw new Error('Upload intent insert returned no expiration timestamp.');
    return { intentId, expiresAt: new Date(row.expires_at).toISOString() };
  }

  private async readUploadSigningDetails(manager: EntityManager, actorId: string,
    intentId: string): Promise<ListingUploadSigningDetails | null> {
    this.requireActiveTransaction(manager, 'Upload capability lookup');
    const [row] = await manager.query(`SELECT id,quarantine_bucket,quarantine_key,expected_bytes,
        expected_content_type,expected_sha256,expires_at::text AS expires_at
      FROM listing.media_upload_intents
      WHERE id=$1 AND owner_user_id=$2 AND state='RESERVED' AND expires_at > clock_timestamp()`,
    [intentId, actorId]) as Array<{ id: string; quarantine_bucket: string; quarantine_key: string;
      expected_bytes: string; expected_content_type: ListingUploadSigningDetails['contentType'];
      expected_sha256: string; expires_at: string }>;
    if (!row) return null;
    return {
      intentId: row.id,
      expiresAt: new Date(row.expires_at).toISOString(),
      bucket: row.quarantine_bucket,
      key: row.quarantine_key,
      sizeBytes: Number(row.expected_bytes),
      contentType: row.expected_content_type,
      sha256: row.expected_sha256.trim(),
    };
  }

  private async cancelListingUpload(manager: EntityManager, actorId: string, listingId: string,
    intentId: string): Promise<CancelListingUploadResult> {
    this.requireActiveTransaction(manager, 'Upload cancellation');
    const [intent] = await manager.query(`SELECT state FROM listing.media_upload_intents
      WHERE id=$1 AND listing_id=$2 AND owner_user_id=$3 FOR NO KEY UPDATE`,
    [intentId, listingId, actorId]) as Array<{ state: string }>;
    if (!intent) throw new ListingNotFoundError();
    if (intent.state === 'CANCELLED') return { listingId, intentId, state: 'CANCELLED' };
    if (intent.state !== 'RESERVED' && intent.state !== 'RECONCILIATION_PENDING') {
      throw new ListingCommandConflictError();
    }
    const [rows] = await manager.query(`UPDATE listing.media_upload_intents
      SET state='CANCELLED',cancelled_at=clock_timestamp(),updated_at=clock_timestamp()
      WHERE id=$1 AND state IN ('RESERVED','RECONCILIATION_PENDING') RETURNING id`, [intentId]) as
      [Array<{ id: string }>, number];
    if (rows.length !== 1) throw new ListingCommandConflictError();
    return { listingId, intentId, state: 'CANCELLED' };
  }

  private async setListingMedia(manager: EntityManager, actorId: string, listingId: string,
    input: SetListingMediaInput): Promise<SetListingMediaResult> {
    this.requireActiveTransaction(manager, 'Listing media mutation');
    const [listing] = await manager.query(`SELECT status,version::text AS version,current_version::text AS current_version
      FROM listing.listings WHERE id=$1 AND seller_user_id=$2 FOR NO KEY UPDATE`, [listingId, actorId]) as
      Array<{ status: string; version: string; current_version: string }>;
    if (!listing) throw new ListingNotFoundError();
    if (!['DRAFT', 'REJECTED'].includes(listing.status) || listing.version !== input.expectedVersion) {
      throw new ListingCommandConflictError();
    }
    const activeAuctions = await manager.query(`SELECT 1 FROM auction.auctions
      WHERE listing_id=$1 AND status IN ('SCHEDULED','LIVE','SUSPENDED') LIMIT 1`, [listingId]);
    if (activeAuctions.length > 0) throw new ListingCommandConflictError();

    const [observedManifest] = await manager.query(`SELECT id,revision::text AS revision,state,is_current
      FROM listing.media_manifests WHERE listing_id=$1 AND listing_version=$2 AND is_current=true`,
    [listingId, listing.current_version]) as Array<{ id: string; revision: string; state: string; is_current: boolean }>;
    if (!observedManifest || observedManifest.revision !== input.expectedManifestRevision ||
      observedManifest.state !== 'DRAFT' || !observedManifest.is_current) throw new ListingCommandConflictError();

    const currentLinks = await manager.query(`SELECT asset_id FROM listing.media_manifest_items
      WHERE manifest_id=$1 ORDER BY position`, [observedManifest.id]) as Array<{ asset_id: string }>;
    const assetsToLock = [...new Set([...currentLinks.map(row => row.asset_id), ...input.assetIds])].sort();
    const lockedAssets = assetsToLock.length === 0 ? [] : await manager.query(`SELECT id,state
      FROM listing.media_assets WHERE id=ANY($1::uuid[]) AND listing_id=$2 AND owner_user_id=$3
      ORDER BY id FOR SHARE`, [assetsToLock, listingId, actorId]) as Array<{ id: string; state: string }>;
    if (lockedAssets.length !== assetsToLock.length || lockedAssets.some(({ state }) => state !== 'READY') ||
      input.assetIds.some(id => !lockedAssets.some(asset => asset.id === id))) {
      throw new ListingCommandConflictError();
    }

    const [manifest] = await manager.query(`SELECT revision::text AS revision,state,is_current
      FROM listing.media_manifests WHERE id=$1 FOR NO KEY UPDATE`, [observedManifest.id]) as
      Array<{ revision: string; state: string; is_current: boolean }>;
    if (!manifest || manifest.revision !== input.expectedManifestRevision ||
      manifest.state !== 'DRAFT' || !manifest.is_current) throw new ListingCommandConflictError();

    const [reservations] = await manager.query(`SELECT count(*)::int AS count
      FROM listing.media_upload_intents i LEFT JOIN listing.media_assets a ON a.upload_intent_id=i.id
      WHERE i.manifest_id=$1 AND (
        i.state IN ('RESERVED', 'RECONCILIATION_PENDING') OR
        (i.state='ADMITTED' AND i.processing_deadline > clock_timestamp()
         AND a.state IN ('PENDING','PROCESSING'))
      )`, [observedManifest.id]) as Array<{ count: number }>;
    if (input.assetIds.length + Number(reservations?.count ?? 0) > 8) throw new ListingCommandConflictError();

    const currentAssetIds = currentLinks.map(row => row.asset_id);
    const unchanged = currentAssetIds.length === input.assetIds.length &&
      currentAssetIds.every((assetId, index) => assetId === input.assetIds[index]);
    if (unchanged) {
      return { listingId, version: listing.version, manifestRevision: manifest.revision, assetIds: input.assetIds };
    }

    const nextRevision = (BigInt(manifest.revision) + 1n).toString();
    if (BigInt(nextRevision) > 9_223_372_036_854_775_807n) throw new ListingCommandConflictError();
    await manager.query('DELETE FROM listing.media_manifest_items WHERE manifest_id=$1', [observedManifest.id]);
    await manager.query('UPDATE listing.media_manifests SET revision=$2 WHERE id=$1', [observedManifest.id, nextRevision]);
    for (const [position, assetId] of input.assetIds.entries()) {
      await manager.query(`INSERT INTO listing.media_manifest_items
        (id,manifest_id,listing_id,listing_version,owner_user_id,asset_id,position)
        VALUES($1,$2,$3,$4,$5,$6,$7)`, [randomUUID(), observedManifest.id, listingId,
        listing.current_version, actorId, assetId, position]);
    }
    return { listingId, version: listing.version, manifestRevision: nextRevision, assetIds: input.assetIds };
  }

  private requireActiveTransaction(manager: EntityManager, operation: string): void {
    if (!manager.queryRunner?.isTransactionActive) throw new Error(`${operation} requires an active Listing transaction.`);
  }

  private async createDraft(manager: EntityManager, actorId: string,
    input: CreateListingDraftInput): Promise<CreateListingDraftResult> {
    const category = await manager.query(`SELECT code FROM listing.categories
      WHERE code=$1 AND enabled=true FOR SHARE`, [input.categoryCode]);
    const condition = await manager.query(`SELECT code FROM listing.conditions
      WHERE code=$1 AND enabled=true FOR SHARE`, [input.conditionCode]);
    if (category.length !== 1 || condition.length !== 1) throw new InvalidListingInputError();

    const [seller] = await manager.query(`SELECT id FROM seller.seller_profiles
      WHERE user_id=$1 AND status='APPROVED'`, [actorId]) as Array<{ id: string }>;
    if (!seller) throw new Error('Eligible seller profile disappeared within its locked transaction.');

    const listingId = randomUUID();
    await manager.query(`INSERT INTO listing.listings
      (id,seller_id,seller_user_id,current_version,status,version)
      VALUES($1,$2,$3,1,'DRAFT',1)`, [listingId, seller.id, actorId]);
    await manager.query(`INSERT INTO listing.listing_versions
      (listing_id,version,title,description,category_code,condition_code)
      VALUES($1,1,$2,$3,$4,$5)`,
    [listingId, input.title, input.description, input.categoryCode, input.conditionCode]);
    await manager.query(`INSERT INTO listing.media_manifests
      (id,listing_id,listing_version,owner_user_id,revision,state,is_current)
      VALUES($1,$2,1,$3,1,'DRAFT',true)`, [randomUUID(), listingId, actorId]);
    return { listingId, status: 'DRAFT', version: '1' };
  }

  private async listOwnListings(manager: EntityManager, actorId: string, limit: number,
    cursor: OwnListingsCursor | null): Promise<OwnListingPage> {
    const rows = await manager.query(`SELECT l.id AS listing_id,l.status,l.version::text AS version,
        l.current_version::text AS current_content_version,v.title,v.description,v.category_code,v.condition_code,
        l.created_at::text AS created_at,l.updated_at::text AS updated_at
      FROM listing.listings l
      JOIN listing.listing_versions v ON v.listing_id=l.id AND v.version=l.current_version
      WHERE l.seller_user_id=$1 AND ($2::timestamptz IS NULL OR (l.updated_at,l.id)<($2::timestamptz,$3::uuid))
      ORDER BY l.updated_at DESC,l.id DESC LIMIT $4`,
    [actorId, cursor?.updatedAt ?? null, cursor?.listingId ?? null, limit + 1]) as Array<{
      listing_id: string; status: string; version: string; current_content_version: string; title: string;
      description: string; category_code: string; condition_code: string; created_at: string; updated_at: string;
    }>;
    const hasNext = rows.length > limit;
    const page = rows.slice(0, limit);
    const items = page.map(row => ({ listingId: row.listing_id, status: row.status, version: row.version,
      currentContentVersion: row.current_content_version, title: row.title, description: row.description,
      categoryCode: row.category_code, conditionCode: row.condition_code,
      createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString() }));
    const last = page.at(-1);
    return { items, nextCursor: hasNext && last
      ? encodeOwnListingsCursor({ updatedAt: last.updated_at, listingId: last.listing_id }) : null };
  }

  private async readOwnListingMedia(manager: EntityManager, actorId: string,
    listingId: string): Promise<OwnListingMediaSnapshot | null> {
    if (!manager.queryRunner?.isTransactionActive) {
      throw new Error('Reading own listing media requires an active Listing transaction.');
    }
    type MediaRow = {
      listing_id: string;
      version: string;
      manifest_revision: string | null;
      asset_id: string | null;
      position: number | null;
      asset_state: string | null;
      variant: string | null;
      object_bucket: string | null;
      object_key: string | null;
      object_version_id: string | null;
    };
    const rows = await manager.query(`SELECT l.id AS listing_id,l.version::text AS version,
        m.revision::text AS manifest_revision,i.asset_id,i.position,a.state AS asset_state,
        v.variant,v.object_bucket,v.object_key,v.object_version_id
      FROM listing.listings l
      LEFT JOIN listing.media_manifests m ON m.listing_id=l.id AND m.listing_version=l.current_version AND m.is_current=true
      LEFT JOIN listing.media_manifest_items i ON i.manifest_id=m.id
      LEFT JOIN listing.media_assets a ON a.id=i.asset_id
      LEFT JOIN listing.media_asset_variants v ON v.asset_id=a.id
      WHERE l.id=$1 AND l.seller_user_id=$2
      ORDER BY i.position,CASE v.variant WHEN 'THUMBNAIL' THEN 0 WHEN 'DETAIL' THEN 1 ELSE 2 END`,
    [listingId, actorId]) as MediaRow[];
    if (rows.length === 0) return null;
    const first = rows[0];
    if (!first?.manifest_revision) return null;

    const items = new Map<string, {
      assetId: string;
      position: number;
      variants: Partial<Record<'thumbnail' | 'detail', { bucket: string; key: string; versionId: string }>>;
    }>();
    for (const row of rows) {
      if (!row.asset_id) continue;
      if (row.asset_state !== 'READY' || row.position === null ||
        !row.variant || !row.object_bucket || !row.object_key || !row.object_version_id) return null;
      const variant = row.variant === 'THUMBNAIL' ? 'thumbnail' : row.variant === 'DETAIL' ? 'detail' : null;
      if (!variant) return null;
      const item = items.get(row.asset_id) ?? {
        assetId: row.asset_id,
        position: row.position,
        variants: {},
      };
      if (item.variants[variant]) return null;
      item.variants[variant] = {
        bucket: row.object_bucket,
        key: row.object_key,
        versionId: row.object_version_id,
      };
      items.set(row.asset_id, item);
    }
    const mediaItems = [...items.values()].sort((a, b) => a.position - b.position);
    if (mediaItems.some(item => !item.variants.thumbnail || !item.variants.detail)) return null;
    return {
      listingId: first.listing_id,
      version: first.version,
      manifestRevision: first.manifest_revision,
      items: mediaItems.map(item => ({
        assetId: item.assetId,
        position: item.position,
        variants: {
          thumbnail: item.variants.thumbnail!,
          detail: item.variants.detail!,
        },
      })),
    };
  }

  private async readOwnListingUploadStatuses(manager: EntityManager, actorId: string,
    listingId: string): Promise<OwnListingUploadStatusesSnapshot | null> {
    if (!manager.queryRunner?.isTransactionActive) {
      throw new Error('Reading own listing upload statuses requires an active Listing transaction.');
    }
    type UploadRow = {
      listing_id: string;
      version: string;
      manifest_revision: string | null;
      intent_id: string;
      intent_state: string;
      expires_at: string;
      asset_id: string | null;
      asset_state: string | null;
      job_state: string | null;
      position: number | null;
    };
    const rows = await manager.query(`SELECT l.id AS listing_id,l.version::text AS version,
        m.revision::text AS manifest_revision,i.id AS intent_id,i.state AS intent_state,
        i.expires_at::text AS expires_at,a.id AS asset_id,a.state AS asset_state,
        j.state AS job_state,mi.position
      FROM listing.listings l
      JOIN listing.media_manifests m ON m.listing_id=l.id AND m.listing_version=l.current_version
        AND m.is_current=true
      LEFT JOIN listing.media_upload_intents i ON i.manifest_id=m.id AND (
        i.state IN ('RESERVED','RECONCILIATION_PENDING') OR i.created_at >= clock_timestamp()-interval '1 hour'
        OR EXISTS (SELECT 1 FROM listing.media_assets linked_asset
          JOIN listing.media_manifest_items linked_item ON linked_item.asset_id=linked_asset.id
          WHERE linked_asset.upload_intent_id=i.id AND linked_item.manifest_id=m.id)
      )
      LEFT JOIN listing.media_assets a ON a.upload_intent_id=i.id
      LEFT JOIN listing.media_processing_jobs j ON j.asset_id=a.id
      LEFT JOIN listing.media_manifest_items mi ON mi.asset_id=a.id AND mi.manifest_id=m.id
      WHERE l.id=$1 AND l.seller_user_id=$2
      ORDER BY i.created_at DESC NULLS LAST,i.id DESC LIMIT 64`, [listingId, actorId]) as UploadRow[];
    if (rows.length === 0 || !rows[0]?.manifest_revision) return null;
    const uploads = rows.flatMap(row => {
      if (!row.intent_id) return [];
      let state: OwnListingUploadStatusesSnapshot['uploads'][number]['state'];
      if (row.intent_state === 'RESERVED') state = 'UPLOAD_PENDING';
      else if (row.intent_state === 'RECONCILIATION_PENDING') state = 'VERIFYING_UPLOAD';
      else if (row.intent_state === 'EXPIRED') state = 'EXPIRED';
      else if (row.intent_state === 'CANCELLED') state = 'CANCELLED';
      else if (row.intent_state === 'REJECTED' || row.asset_state === 'REJECTED' ||
          row.asset_state === 'DELETING' || row.asset_state === 'DELETED' || row.job_state === 'TERMINAL_FAILURE') {
        state = 'FAILED';
      } else if (row.intent_state === 'ADMITTED' && row.asset_state === 'READY') state = 'READY';
      else if (row.intent_state === 'ADMITTED' && ['PENDING', 'PROCESSING'].includes(row.asset_state ?? '')) {
        state = 'PROCESSING';
      } else {
        throw new Error('Listing upload intent has an unsupported persisted state.');
      }
      return [{ intentId: row.intent_id, state, expiresAt: new Date(row.expires_at).toISOString(),
        assetId: row.asset_id, position: row.position }];
    });
    return { listingId: rows[0].listing_id, version: rows[0].version,
      manifestRevision: rows[0].manifest_revision, uploads };
  }

  private async editDraft(manager: EntityManager, actorId: string, listingId: string,
    input: EditListingDraftInput): Promise<EditListingDraftResult> {
    const rows = await manager.query(`SELECT status,version::text AS version,current_version::text AS current_version
      FROM listing.listings WHERE id=$1 AND seller_user_id=$2 FOR NO KEY UPDATE`, [listingId, actorId]) as
      Array<{ status: string; version: string; current_version: string }>;
    const listing = rows[0];
    if (!listing || !['DRAFT', 'REJECTED'].includes(listing.status) || listing.version !== input.expectedVersion) {
      throw new ListingCommandConflictError();
    }
    const activeAuctions = await manager.query(`SELECT 1 FROM auction.auctions
      WHERE listing_id=$1 AND status IN ('SCHEDULED','LIVE','SUSPENDED') LIMIT 1`, [listingId]);
    if (activeAuctions.length > 0) throw new ListingCommandConflictError();
    const category = await manager.query(
      'SELECT code FROM listing.categories WHERE code=$1 AND enabled=true FOR SHARE', [input.categoryCode],
    );
    const condition = await manager.query(
      'SELECT code FROM listing.conditions WHERE code=$1 AND enabled=true FOR SHARE', [input.conditionCode],
    );
    if (category.length !== 1 || condition.length !== 1) throw new InvalidListingInputError();

    const [currentManifest] = await manager.query(`SELECT id,revision::text AS revision,state
      FROM listing.media_manifests
      WHERE listing_id=$1 AND listing_version=$2 AND is_current=true`,
    [listingId, listing.current_version]) as Array<{ id: string; revision: string; state: string }>;
    if (!currentManifest || !['DRAFT', 'SUBMITTED'].includes(currentManifest.state)) {
      throw new ListingCommandConflictError();
    }
    const selectedAssets = await manager.query(`SELECT asset_id
      FROM listing.media_manifest_items WHERE manifest_id=$1 ORDER BY asset_id`, [currentManifest.id]) as
      Array<{ asset_id: string }>;
    if (selectedAssets.length > 0 && input.expectedManifestRevision === undefined) {
      throw new ListingCommandConflictError();
    }
    if (input.expectedManifestRevision !== undefined && input.expectedManifestRevision !== currentManifest.revision) {
      throw new ListingCommandConflictError();
    }
    if (selectedAssets.length > 0) {
      const assetIds = selectedAssets.map(({ asset_id }) => asset_id);
      const lockedAssets = await manager.query(`SELECT id,state FROM listing.media_assets
        WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE`, [assetIds]) as Array<{ id: string; state: string }>;
      if (lockedAssets.length !== assetIds.length || lockedAssets.some(({ state }) => state !== 'READY')) {
        throw new ListingCommandConflictError();
      }
    }
    const [lockedManifest] = await manager.query(`SELECT revision::text AS revision,state,is_current
      FROM listing.media_manifests WHERE id=$1 FOR NO KEY UPDATE`, [currentManifest.id]) as
      Array<{ revision: string; state: string; is_current: boolean }>;
    if (!lockedManifest || !lockedManifest.is_current || lockedManifest.revision !== currentManifest.revision ||
      lockedManifest.state !== currentManifest.state) throw new ListingCommandConflictError();

    const nextContentVersion = (BigInt(listing.current_version) + 1n).toString();
    const nextAggregateVersion = (BigInt(listing.version) + 1n).toString();
    await manager.query(`INSERT INTO listing.listing_versions
      (listing_id,version,title,description,category_code,condition_code)
      VALUES($1,$2,$3,$4,$5,$6)`, [listingId, nextContentVersion, input.title, input.description,
      input.categoryCode, input.conditionCode]);
    await manager.query(`UPDATE listing.listings SET status='DRAFT',current_version=$2,version=$3,
      updated_at=clock_timestamp() WHERE id=$1`, [listingId, nextContentVersion, nextAggregateVersion]);
    if (lockedManifest.state === 'DRAFT') {
      await manager.query(`UPDATE listing.media_manifests SET is_current=false,state='SUPERSEDED' WHERE id=$1`,
        [currentManifest.id]);
    } else {
      await manager.query('UPDATE listing.media_manifests SET is_current=false WHERE id=$1', [currentManifest.id]);
    }
    const nextManifestId = randomUUID();
    await manager.query(`INSERT INTO listing.media_manifests
      (id,listing_id,listing_version,owner_user_id,revision,state,is_current)
      VALUES($1,$2,$3,$4,1,'DRAFT',true)`, [nextManifestId, listingId, nextContentVersion, actorId]);
    if (selectedAssets.length > 0) {
      await manager.query(`INSERT INTO listing.media_manifest_items
        (id,manifest_id,listing_id,listing_version,owner_user_id,asset_id,position)
        SELECT gen_random_uuid(),$1,$2,$3,$4,asset_id,position
        FROM listing.media_manifest_items WHERE manifest_id=$5 ORDER BY position`,
      [nextManifestId, listingId, nextContentVersion, actorId, currentManifest.id]);
    }
    return { listingId, status: 'DRAFT', version: nextAggregateVersion,
      currentContentVersion: nextContentVersion };
  }

  private async submitListingForReview(manager: EntityManager, actorId: string, listingId: string,
    input: SubmitListingForReviewInput): Promise<SubmitListingForReviewResult> {
    this.requireActiveTransaction(manager, 'Listing submission');
    const listings = await manager.query(`SELECT seller_id,status,version::text AS version,
        current_version::text AS current_version
      FROM listing.listings WHERE id=$1 AND seller_user_id=$2 FOR NO KEY UPDATE`, [listingId, actorId]) as
      Array<{ seller_id: string; status: string; version: string; current_version: string }>;
    const listing = listings[0];
    if (!listing) throw new ListingNotFoundError();
    if (!['DRAFT', 'REJECTED'].includes(listing.status) || listing.version !== input.expectedVersion) {
      throw new ListingCommandConflictError();
    }

    const activeAuctions = await manager.query(`SELECT 1 FROM auction.auctions
      WHERE listing_id=$1 AND status IN ('SCHEDULED','LIVE','SUSPENDED') LIMIT 1`, [listingId]);
    if (activeAuctions.length > 0) throw new ListingCommandConflictError();

    const versions = await manager.query(`SELECT submitted_at FROM listing.listing_versions
      WHERE listing_id=$1 AND version=$2 FOR NO KEY UPDATE`, [listingId, listing.current_version]) as
      Array<{ submitted_at: Date | null }>;
    if (!versions[0] || versions[0].submitted_at !== null) throw new ListingCommandConflictError();

    const manifests = await manager.query(`SELECT id,revision::text AS revision,state,is_current
      FROM listing.media_manifests WHERE listing_id=$1 AND listing_version=$2 AND is_current=true
      FOR NO KEY UPDATE`, [listingId, listing.current_version]) as
      Array<{ id: string; revision: string; state: string; is_current: boolean }>;
    const manifest = manifests[0];
    if (!manifest || manifest.state !== 'DRAFT' || !manifest.is_current ||
      manifest.revision !== input.expectedManifestRevision) throw new ListingCommandConflictError();

    const activeIntents = await manager.query(`SELECT i.id FROM listing.media_upload_intents i
      WHERE i.manifest_id=$1 AND (
        i.state IN ('RESERVED','RECONCILIATION_PENDING') OR
        (i.state='ADMITTED' AND i.processing_deadline > clock_timestamp() AND EXISTS (
          SELECT 1 FROM listing.media_assets a WHERE a.upload_intent_id=i.id AND a.state IN ('PENDING','PROCESSING')
        ))
      ) ORDER BY i.id FOR NO KEY UPDATE`, [manifest.id]);
    if (activeIntents.length > 0) throw new ListingCommandConflictError();

    const assets = await manager.query(`SELECT a.id,a.state FROM listing.media_manifest_items i
      JOIN listing.media_assets a ON a.id=i.asset_id AND a.listing_id=i.listing_id
        AND a.owner_user_id=i.owner_user_id
      WHERE i.manifest_id=$1 ORDER BY a.id FOR SHARE OF a`, [manifest.id]) as
      Array<{ id: string; state: string }>;
    if (assets.length < 1 || assets.length > 8 || assets.some(asset => asset.state !== 'READY')) {
      throw new ListingCommandConflictError();
    }

    const nextAggregateVersion = (BigInt(listing.version) + 1n).toString();
    if (BigInt(nextAggregateVersion) > 9_223_372_036_854_775_807n) throw new ListingCommandConflictError();
    const [submittedVersions, submittedVersionCount] = await manager.query(`WITH timing AS (SELECT clock_timestamp() AS submitted_at)
      UPDATE listing.listing_versions version SET submitted_at=timing.submitted_at
      FROM timing WHERE version.listing_id=$1 AND version.version=$2 AND version.submitted_at IS NULL
      RETURNING version.submitted_at`, [listingId, listing.current_version]) as
      [Array<{ submitted_at: Date }>, number];
    if (submittedVersionCount !== 1 || submittedVersions.length !== 1) throw new ListingCommandConflictError();
    await manager.query(`UPDATE listing.media_manifests SET state='SUBMITTED',submitted_at=$2 WHERE id=$1`,
      [manifest.id, submittedVersions[0]!.submitted_at]);
    await manager.query(`UPDATE listing.listings SET status='PENDING_REVIEW',version=$2,
      updated_at=clock_timestamp() WHERE id=$1`, [listingId, nextAggregateVersion]);

    const payload = { listingId, listingVersion: listing.current_version,
      manifestId: manifest.id, manifestRevision: manifest.revision, testData: true };
    await manager.query(`INSERT INTO integration.audit_logs
      (id,actor_id,action,resource_type,resource_id,after_data)
      VALUES($1,$2,'listing.submitted','listing.listing',$3,$4::jsonb)`,
    [randomUUID(), actorId, listingId, JSON.stringify(payload)]);
    await manager.query(`INSERT INTO integration.outbox_events
      (event_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,payload)
      VALUES($1,'listing.listing',$2,$3,'listing.submitted.v1',1,$4::jsonb)`,
    [randomUUID(), listingId, nextAggregateVersion, JSON.stringify(payload)]);

    return { listingId, status: 'PENDING_REVIEW', version: nextAggregateVersion,
      currentContentVersion: listing.current_version };
  }
}
