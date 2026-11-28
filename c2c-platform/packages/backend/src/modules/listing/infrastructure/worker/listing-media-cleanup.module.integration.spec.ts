import { randomUUID } from 'node:crypto';

import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { INestApplication } from '@nestjs/common';
import { ExpressAdapter } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { DataSource, type DataSourceOptions } from 'typeorm';

import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { ListingMediaProcessingModule } from './listing-media-processing.module';

describe('Listing media cleanup production worker registration contract', () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let database: Awaited<ReturnType<typeof createDisposableTestDatabase>>;
  let app: INestApplication | undefined;

  beforeAll(async () => {
    database = await createDisposableTestDatabase();
    await runMigrationsWithAdvisoryLock(database.dataSource);
    process.env.DATABASE_URL = String(
      (database.dataSource.options as Extract<DataSourceOptions, { type: 'postgres' }>).url,
    );
  });

  afterAll(async () => {
    if (app) await app.close();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (database) await database.dispose();
  });

  it('deletes a tombstoned source and variant through the configured module and recovers after provider failure', async () => {
    const send = jest.fn()
      .mockRejectedValueOnce(new Error('temporary provider outage'))
      .mockResolvedValue({});
    const moduleRef = await Test.createTestingModule({
      imports: [ListingMediaProcessingModule.register({
        enabled: true,
        region: 'ap-southeast-1',
        quarantineBucket: `quarantine-${randomUUID()}`,
        processedBucket: `processed-${randomUUID()}`,
        pollIntervalMs: 100,
      })],
    }).overrideProvider(S3Client).useValue({ send, destroy: jest.fn() }).compile();
    app = moduleRef.createNestApplication(new ExpressAdapter(), { logger: false });

    const dataSource = app.get(DataSource);
    await runMigrationsWithAdvisoryLock(dataSource);
    const fixture = await seedUnreferencedAsset(dataSource);
    await app.init();

    const deadline = Date.now() + 4_000;
    let state: string | undefined;
    while (Date.now() < deadline) {
      const [row] = await dataSource.query('SELECT state FROM listing.media_assets WHERE id=$1', [fixture.assetId]) as
        Array<{ state: string }>;
      state = row?.state;
      if (state === 'DELETED') break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    expect(state).toBe('DELETED');
    const commands = send.mock.calls.map(([command]) => command as DeleteObjectCommand);
    expect(commands).toHaveLength(3);
    expect(commands.every(command => command instanceof DeleteObjectCommand)).toBe(true);
    expect(commands.map(command => command.input)).toEqual([
      { Bucket: fixture.sourceBucket, Key: fixture.sourceKey, VersionId: fixture.sourceVersionId },
      { Bucket: fixture.sourceBucket, Key: fixture.sourceKey, VersionId: fixture.sourceVersionId },
      { Bucket: fixture.variantBucket, Key: fixture.variantKey, VersionId: fixture.variantVersionId },
    ]);

    await app.close();
    expect(dataSource.isInitialized).toBe(false);
    app = undefined;
  }, 20_000);
});

async function seedUnreferencedAsset(dataSource: DataSource): Promise<{
  assetId: string; sourceBucket: string; sourceKey: string; sourceVersionId: string;
  variantBucket: string; variantKey: string; variantVersionId: string;
}> {
  const ownerId = randomUUID();
  const sellerId = randomUUID();
  const listingId = randomUUID();
  const manifestId = randomUUID();
  const intentId = randomUUID();
  const assetId = randomUUID();
  const sourceBucket = 'cleanup-private-quarantine';
  const sourceKey = `source/${intentId}`;
  const sourceVersionId = `source-version-${intentId}`;
  const variantBucket = 'cleanup-private-processed';
  const variantKey = `processed/${assetId}/thumbnail.webp`;
  const variantVersionId = `thumbnail-version-${assetId}`;
  const sha256 = 'a'.repeat(64);

  await dataSource.transaction(async manager => {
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
      VALUES($1,$2,$3,1,$4,1,$5,$6,1,'image/png',$7,'ADMITTED',clock_timestamp()+interval '10 minutes',
       $8,$7,clock_timestamp(),clock_timestamp(),clock_timestamp()+interval '1 hour')`,
    [intentId, ownerId, listingId, manifestId, sourceBucket, sourceKey, sha256, sourceVersionId]);
    await manager.query(`INSERT INTO listing.media_assets
      (id,upload_intent_id,owner_user_id,listing_id,source_bucket,source_key,source_version_id,
       source_sha256,original_bytes,detected_content_type,width,height,processor_version,state,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,1,'image/png',1,1,'fixture-processor','READY',
       clock_timestamp()-interval '25 hours')`,
    [assetId, intentId, ownerId, listingId, sourceBucket, sourceKey, sourceVersionId, sha256]);
    await manager.query(`INSERT INTO listing.media_asset_variants
      (id,asset_id,variant,object_bucket,object_key,object_version_id,sha256,size_bytes,width,height)
      VALUES($1,$2,'THUMBNAIL',$3,$4,$5,$6,1,1,1)`,
    [randomUUID(), assetId, variantBucket, variantKey, variantVersionId, sha256]);
  });
  return { assetId, sourceBucket, sourceKey, sourceVersionId, variantBucket, variantKey, variantVersionId };
}
