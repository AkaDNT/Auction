import { randomUUID } from 'node:crypto';

import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { DataSource } from 'typeorm';

import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { CleanupListingMediaAssets, type ListingMediaCleanupStore } from '../../application/cleanup-listing-media-assets';
import { PostgresListingMediaCleanupStore } from './postgres-listing-media-cleanup-store';
import { S3VersionedMediaObjectDeleter } from '../storage/s3-versioned-media-object-deleter';

describe('listing media cleanup production persistence and orchestration', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;

  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
  });

  afterAll(async () => {
    if (dispose) await dispose();
  });

  async function createUnreferencedReadyAsset(): Promise<{
    assetId: string; manifestId: string; sourceKey: string; sourceVersionId: string;
  }> {
    const ownerId = randomUUID();
    const sellerId = randomUUID();
    const listingId = randomUUID();
    const manifestId = randomUUID();
    const intentId = randomUUID();
    const assetId = randomUUID();
    const sha256 = 'a'.repeat(64);
    await db.transaction(async manager => {
    await manager.query('INSERT INTO identity.users(id) VALUES($1)', [ownerId]);
    await manager.query(`INSERT INTO seller.seller_profiles(id,user_id,current_profile_version,status)
      VALUES($1,$2,1,'APPROVED')`, [sellerId, ownerId]);
    await manager.query(`INSERT INTO seller.seller_profile_versions(seller_id,version,fake_display_name,fake_description)
      VALUES($1,1,'Fixture seller','Fixture seller description')`, [sellerId]);
    await manager.query(`INSERT INTO listing.listings(id,seller_id,seller_user_id,current_version,status)
      VALUES($1,$2,$3,1,'DRAFT')`, [listingId, sellerId, ownerId]);
    await manager.query(`INSERT INTO listing.listing_versions
      (listing_id,version,title,description,category_code,condition_code)
      VALUES($1,1,'Fixture listing','Fixture listing description','electronics','used-good')`, [listingId]);
    await manager.query(`INSERT INTO listing.media_manifests(id,listing_id,listing_version,owner_user_id)
      VALUES($1,$2,1,$3)`, [manifestId, listingId, ownerId]);
    await manager.query(`INSERT INTO listing.media_upload_intents
      (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
       quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,
       state,expires_at,source_version_id,source_sha256,storage_completed_at,admitted_at,processing_deadline)
      VALUES($1,$2,$3,1,$4,1,'private-quarantine',$5,1,'image/png',$6,'ADMITTED',
       clock_timestamp()+interval '10 minutes',$7,$6,clock_timestamp(),clock_timestamp(),
       clock_timestamp()+interval '1 hour')`,
    [intentId, ownerId, listingId, manifestId, `source/${intentId}`, sha256, `source-version-${intentId}`]);
    await manager.query(`INSERT INTO listing.media_assets
      (id,upload_intent_id,owner_user_id,listing_id,source_bucket,source_key,source_version_id,
       source_sha256,original_bytes,detected_content_type,width,height,processor_version,state,created_at)
      VALUES($1,$2,$3,$4,'private-quarantine',$5,$6,$7,1,'image/png',1,1,'fixture-processor','READY',
       clock_timestamp()-interval '25 hours')`,
    [assetId, intentId, ownerId, listingId, `source/${intentId}`, `source-version-${intentId}`, sha256]);
    await manager.query(`INSERT INTO listing.media_asset_variants
      (id,asset_id,variant,object_bucket,object_key,object_version_id,sha256,size_bytes,width,height)
      VALUES($1,$2,'THUMBNAIL','private-processed',$3,$4,$5,1,1,1)`,
    [randomUUID(), assetId, `processed/${assetId}/thumbnail.webp`, `thumbnail-version-${assetId}`, sha256]);
    });
    return { assetId, manifestId, sourceKey: `source/${intentId}`, sourceVersionId: `source-version-${intentId}` };
  }

  it('tombstones an eligible unreferenced asset, deletes pinned source/variant versions, then marks DELETED', async () => {
    const { assetId, sourceKey, sourceVersionId } = await createUnreferencedReadyAsset();
    const send = jest.fn().mockResolvedValue({});
    const cleanup = new CleanupListingMediaAssets(
      new PostgresListingMediaCleanupStore(db),
      new S3VersionedMediaObjectDeleter({ send } as unknown as S3Client),
    );

    await expect(cleanup.execute()).resolves.toEqual({ kind: 'DELETED', assetId, objectCount: 2 });

    const commands = send.mock.calls.map(call => call[0] as DeleteObjectCommand);
    expect(commands.every(command => command instanceof DeleteObjectCommand)).toBe(true);
    expect(commands.map(command => command.input)).toEqual([
      { Bucket: 'private-quarantine', Key: sourceKey, VersionId: sourceVersionId },
      { Bucket: 'private-processed', Key: `processed/${assetId}/thumbnail.webp`, VersionId: `thumbnail-version-${assetId}` },
    ]);
    expect(await db.query('SELECT state,deleted_at IS NOT NULL AS deleted FROM listing.media_assets WHERE id=$1', [assetId]))
      .toEqual([{ state: 'DELETED', deleted: true }]);
    await expect(cleanup.execute()).resolves.toEqual({ kind: 'NO_WORK' });
  });

  it('does not claim a referenced asset and enforces the 24-hour unreferenced grace', async () => {
    const referenced = await createUnreferencedReadyAsset();
    await db.query(`INSERT INTO listing.media_manifest_items
      (id,manifest_id,listing_id,listing_version,owner_user_id,asset_id,position)
      SELECT $1,$2,listing_id,1,owner_user_id,$3,0 FROM listing.media_assets WHERE id=$3`,
    [randomUUID(), referenced.manifestId, referenced.assetId]);

    const recent = await createUnreferencedReadyAsset();
    await db.query(`UPDATE listing.media_assets SET created_at=clock_timestamp()-interval '23 hours'
      WHERE id=$1`, [recent.assetId]);

    const store = new PostgresListingMediaCleanupStore(db);
    await expect(store.claimNext()).resolves.toBeNull();
    expect(await db.query('SELECT state FROM listing.media_assets WHERE id=ANY($1::uuid[]) ORDER BY id',
      [[referenced.assetId, recent.assetId]])).toEqual([{ state: 'READY' }, { state: 'READY' }]);
  });

  it('keeps DELETING after a partial provider failure and resumes exact-version deletion after restart', async () => {
    const { assetId } = await createUnreferencedReadyAsset();
    const send = jest.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('provider unavailable'))
      .mockResolvedValue({});
    const cleanup = new CleanupListingMediaAssets(
      new PostgresListingMediaCleanupStore(db),
      new S3VersionedMediaObjectDeleter({ send } as unknown as S3Client),
    );

    await expect(cleanup.execute()).rejects.toThrow('provider unavailable');
    expect(await db.query('SELECT state,deleted_at FROM listing.media_assets WHERE id=$1', [assetId]))
      .toEqual([{ state: 'DELETING', deleted_at: null }]);
    await expect(cleanup.execute()).resolves.toMatchObject({ kind: 'DELETED', assetId, objectCount: 2 });
    expect(send).toHaveBeenCalledTimes(4);
    expect(await db.query('SELECT state FROM listing.media_assets WHERE id=$1', [assetId]))
      .toEqual([{ state: 'DELETED' }]);
  });

  it('retries idempotent exact-version deletes if final DB completion fails after storage deletion', async () => {
    const { assetId, sourceKey, sourceVersionId } = await createUnreferencedReadyAsset();
    const postgresStore = new PostgresListingMediaCleanupStore(db);
    let failFinalizationOnce = true;
    const store: ListingMediaCleanupStore = {
      claimNext: () => postgresStore.claimNext(),
      markDeleted: async id => {
        if (failFinalizationOnce) {
          failFinalizationOnce = false;
          throw new Error('injected database finalization outage');
        }
        return postgresStore.markDeleted(id);
      },
    };
    const send = jest.fn().mockResolvedValue({});
    const makeCleanup = () => new CleanupListingMediaAssets(
      store,
      new S3VersionedMediaObjectDeleter({ send } as unknown as S3Client),
    );

    await expect(makeCleanup().execute()).rejects.toThrow('injected database finalization outage');
    expect(send).toHaveBeenCalledTimes(2);
    expect(await db.query('SELECT state,deleted_at FROM listing.media_assets WHERE id=$1', [assetId]))
      .toEqual([{ state: 'DELETING', deleted_at: null }]);

    await expect(makeCleanup().execute()).resolves.toEqual({ kind: 'DELETED', assetId, objectCount: 2 });
    expect(send).toHaveBeenCalledTimes(4);
    const commands = send.mock.calls.map(call => (call[0] as DeleteObjectCommand).input);
    expect(commands).toEqual([
      { Bucket: 'private-quarantine', Key: sourceKey, VersionId: sourceVersionId },
      { Bucket: 'private-processed', Key: `processed/${assetId}/thumbnail.webp`, VersionId: `thumbnail-version-${assetId}` },
      { Bucket: 'private-quarantine', Key: sourceKey, VersionId: sourceVersionId },
      { Bucket: 'private-processed', Key: `processed/${assetId}/thumbnail.webp`, VersionId: `thumbnail-version-${assetId}` },
    ]);
    expect(await db.query('SELECT state,deleted_at IS NOT NULL AS deleted FROM listing.media_assets WHERE id=$1', [assetId]))
      .toEqual([{ state: 'DELETED', deleted: true }]);
  });

  it('commits DELETING before a concurrent writer can add a new reference', async () => {
    const { assetId, manifestId } = await createUnreferencedReadyAsset();
    const store = new PostgresListingMediaCleanupStore(db);
    const claimed = await store.claimNext();
    expect(claimed?.assetId).toBe(assetId);

    await expect(db.query(`INSERT INTO listing.media_manifest_items
      (id,manifest_id,listing_id,listing_version,owner_user_id,asset_id,position)
      SELECT $1,$2,listing_id,1,owner_user_id,$3,0 FROM listing.media_assets WHERE id=$3`,
    [randomUUID(), manifestId, assetId])).rejects.toMatchObject({ code: '23514' });
    expect(await db.query('SELECT state FROM listing.media_assets WHERE id=$1', [assetId]))
      .toEqual([{ state: 'DELETING' }]);
  });
});
