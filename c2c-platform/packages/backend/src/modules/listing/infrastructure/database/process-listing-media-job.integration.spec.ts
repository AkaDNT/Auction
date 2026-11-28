import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import sharp from 'sharp';
import type { DataSource } from 'typeorm';

import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { ProcessListingMediaJob } from '../../application/process-listing-media-job';
import { PostgresMediaProcessingJobClaimStore } from './postgres-media-processing-job-claim-store';
import { PostgresMediaProcessingJobFinalizer } from './postgres-media-processing-job-finalizer';
import { S3VersionedMediaSourceDownloader } from '../storage/s3-versioned-media-source-downloader';
import { S3ListingMediaVariantWriter } from '../storage/s3-listing-media-variant-writer';
import { IsolatedSharpImageDecoder } from '../media-processing/sharp-image-decoder';

describe('ProcessListingMediaJob production pipeline', () => {
  let dataSource: DataSource;
  let dispose: () => Promise<void>;

  beforeAll(async () => {
    ({ dataSource, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(dataSource);
  });

  afterAll(async () => {
    if (dispose) await dispose();
  });

  async function seedAdmittedJob(source: Buffer): Promise<{ jobId: string; assetId: string; sourceVersionId: string }> {
    const ownerId = randomUUID();
    const sellerId = randomUUID();
    const listingId = randomUUID();
    const manifestId = randomUUID();
    const intentId = randomUUID();
    const assetId = randomUUID();
    const jobId = randomUUID();
    const sourceVersionId = `source-${randomUUID()}`;
    const sourceKey = `quarantine/${intentId}/source`;
    const sourceBucket = 'quarantine-fixture';
    const sourceSha256 = createHash('sha256').update(source).digest('hex');

    await dataSource.query('INSERT INTO identity.users (id) VALUES ($1)', [ownerId]);
    await dataSource.transaction(async manager => {
      await manager.query(`INSERT INTO seller.seller_profiles (id,user_id,current_profile_version)
        VALUES($1,$2,1)`, [sellerId, ownerId]);
      await manager.query(`INSERT INTO seller.seller_profile_versions
        (seller_id,version,fake_display_name,fake_description)
        VALUES($1,1,'Fixture seller','Fixture seller description')`, [sellerId]);
    });
    await dataSource.transaction(async manager => {
      await manager.query(`INSERT INTO listing.listings
        (id,seller_id,seller_user_id,current_version,version,status)
        VALUES($1,$2,$3,1,1,'DRAFT')`, [listingId, sellerId, ownerId]);
      await manager.query(`INSERT INTO listing.listing_versions
        (listing_id,version,title,description,category_code,condition_code)
        VALUES($1,1,'Fixture listing','Fixture description','electronics','used-good')`, [listingId]);
    });
    await dataSource.query(`INSERT INTO listing.media_manifests
      (id,listing_id,listing_version,owner_user_id,revision,state,is_current)
      VALUES($1,$2,1,$3,1,'DRAFT',true)`, [manifestId, listingId, ownerId]);
    await dataSource.query(`WITH admitted_clock AS (SELECT clock_timestamp() AS at)
      INSERT INTO listing.media_upload_intents
      (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
       quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,
       state,expires_at,source_version_id,source_sha256,storage_completed_at,admitted_at,processing_deadline)
      SELECT $1,$2,$3,1,$4,1,$5,$6,$7,'image/png',$8,'ADMITTED',at+interval '10 minutes',
       $9,$8,at,at,at+interval '24 hours' FROM admitted_clock`,
    [intentId, ownerId, listingId, manifestId, sourceBucket, sourceKey, source.length, sourceSha256,
      sourceVersionId]);
    await dataSource.query(`INSERT INTO listing.media_assets
      (id,upload_intent_id,owner_user_id,listing_id,source_bucket,source_key,source_version_id,
       source_sha256,original_bytes,state)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'PENDING')`,
    [assetId, intentId, ownerId, listingId, sourceBucket, sourceKey, sourceVersionId, sourceSha256, source.length]);
    await dataSource.query(`INSERT INTO listing.media_processing_jobs
      (id,intent_id,asset_id,source_bucket,source_key,source_version_id,source_sha256,
       storage_completed_at,processing_deadline,state)
      SELECT $1,$2,$3,$4,$5,$6,$7,storage_completed_at,processing_deadline,'PENDING'
      FROM listing.media_upload_intents WHERE id=$2`,
    [jobId, intentId, assetId, sourceBucket, sourceKey, sourceVersionId, sourceSha256]);
    return { jobId, assetId, sourceVersionId };
  }

  function createPipeline(source: Buffer, sourceVersionId: string, failSourceDownload = false,
    beforeSourceResponse?: () => Promise<void>) {
    const send = jest.fn(async (command: unknown) => {
      if (command instanceof GetObjectCommand) {
        if (failSourceDownload) throw new Error('synthetic storage outage');
        if (beforeSourceResponse) await beforeSourceResponse();
        return {
          VersionId: sourceVersionId,
          ContentLength: source.length,
          Body: Readable.from([source.subarray(0, 5), source.subarray(5)]),
        };
      }
      if (command instanceof PutObjectCommand) {
        return {
          VersionId: `variant-${command.input.Key?.split('/').at(-1)}`,
          ChecksumSHA256: command.input.ChecksumSHA256,
        };
      }
      throw new Error('Unexpected S3 command in media pipeline test.');
    });
    const client = { send } as unknown as S3Client;
    const jobStore = new PostgresMediaProcessingJobClaimStore(dataSource);
    return {
      send,
      processor: new ProcessListingMediaJob(
        jobStore,
        new S3VersionedMediaSourceDownloader(client),
        new IsolatedSharpImageDecoder(),
        new S3ListingMediaVariantWriter(client, 'processed-fixture'),
        new PostgresMediaProcessingJobFinalizer(dataSource),
        60_000,
      ),
    };
  }

  it('downloads, decodes, writes both variants and finalizes through PostgreSQL production stores', async () => {
    const source = await sharp({
      create: { width: 64, height: 32, channels: 3, background: '#336699' },
    }).png().toBuffer();
    const seeded = await seedAdmittedJob(source);
    const { processor, send } = createPipeline(source, seeded.sourceVersionId);
    const observations: Array<{ event: string; stage: string; jobId: string; intentId: string;
      assetId: string; attempt: number; durationMs: number }> = [];

    await expect(processor.execute(randomUUID(), undefined, event => observations.push(event)))
      .resolves.toBe('READY_AND_ATTACHED');

    expect(send).toHaveBeenCalledTimes(3);
    expect(observations.map(({ event, stage }) => `${event}:${stage}`)).toEqual([
      'listing.media.job.started:claim',
      'listing.media.job.stage_completed:source_download',
      'listing.media.job.stage_completed:image_decode',
      'listing.media.job.stage_completed:variant_write',
      'listing.media.job.stage_completed:finalize',
      'listing.media.job.completed:job',
    ]);
    expect(observations.every(event => event.jobId === seeded.jobId && event.intentId && event.assetId &&
      event.attempt === 1 && Number.isFinite(event.durationMs) && event.durationMs >= 0)).toBe(true);
    expect(await dataSource.query(`SELECT state,detected_content_type,width,height
      FROM listing.media_assets WHERE id=$1`, [seeded.assetId])).toEqual([{
      state: 'READY', detected_content_type: 'image/png', width: 64, height: 32,
    }]);
    expect(await dataSource.query(`SELECT count(*)::int AS count FROM listing.media_asset_variants WHERE asset_id=$1`,
      [seeded.assetId])).toEqual([{ count: 2 }]);
    expect(await dataSource.query(`SELECT state FROM listing.media_processing_jobs WHERE id=$1`, [seeded.jobId]))
      .toEqual([{ state: 'SUCCEEDED' }]);
    expect(await dataSource.query(`SELECT count(*)::int AS count FROM listing.media_manifest_items WHERE asset_id=$1`,
      [seeded.assetId])).toEqual([{ count: 1 }]);
  });

  it('records a storage failure as retryable and releases both job lease and asset processing state', async () => {
    const source = await sharp({ create: { width: 16, height: 8, channels: 3, background: '#336699' } })
      .png().toBuffer();
    const seeded = await seedAdmittedJob(source);
    const { processor, send } = createPipeline(source, seeded.sourceVersionId, true);
    const observations: Array<{ event: string; stage: string; errorCategory?: string; result?: string }> = [];

    await expect(processor.execute(randomUUID(), undefined, event => observations.push(event)))
      .resolves.toBe('RETRY_SCHEDULED');

    expect(send).toHaveBeenCalledTimes(1);
    expect(observations).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'listing.media.job.failed', stage: 'source_download',
        errorCategory: 'RETRYABLE_PROVIDER_FAILURE' }),
      expect.objectContaining({ event: 'listing.media.job.completed', stage: 'job', result: 'RETRY_SCHEDULED' }),
    ]));
    expect(await dataSource.query(`SELECT state,lease_owner FROM listing.media_processing_jobs WHERE id=$1`,
      [seeded.jobId])).toEqual([{ state: 'PENDING', lease_owner: null }]);
    expect(await dataSource.query('SELECT state FROM listing.media_assets WHERE id=$1', [seeded.assetId]))
      .toEqual([{ state: 'PENDING' }]);
  });

  it('makes corrupt source bytes terminal after actual versioned download and decoder validation', async () => {
    const source = Buffer.from('not a valid raster image');
    const seeded = await seedAdmittedJob(source);
    const { processor } = createPipeline(source, seeded.sourceVersionId);
    const observations: Array<{ event: string; stage: string; errorCategory?: string; result?: string }> = [];

    await expect(processor.execute(randomUUID(), undefined, event => observations.push(event)))
      .resolves.toBe('TERMINAL_FAILURE');

    expect(observations).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'listing.media.job.failed', stage: 'image_decode', errorCategory: 'INVALID_IMAGE' }),
      expect.objectContaining({ event: 'listing.media.job.failed', stage: 'job', result: 'TERMINAL_FAILURE' }),
    ]));
    expect(await dataSource.query(`SELECT state,terminal_reason FROM listing.media_processing_jobs WHERE id=$1`,
      [seeded.jobId])).toEqual([{ state: 'TERMINAL_FAILURE', terminal_reason: 'INVALID_IMAGE' }]);
    expect(await dataSource.query('SELECT state FROM listing.media_assets WHERE id=$1', [seeded.assetId]))
      .toEqual([{ state: 'REJECTED' }]);
  });

  it('aborts an in-flight source read on shutdown and durably releases the job for retry', async () => {
    const source = await sharp({ create: { width: 16, height: 8, channels: 3, background: '#336699' } })
      .png().toBuffer();
    const seeded = await seedAdmittedJob(source);
    let markSourceStarted!: () => void;
    let releaseSource!: () => void;
    const sourceStarted = new Promise<void>(resolve => { markSourceStarted = resolve; });
    const sourceGate = new Promise<void>(resolve => { releaseSource = resolve; });
    const { processor } = createPipeline(source, seeded.sourceVersionId, false, async () => {
      markSourceStarted();
      await sourceGate;
    });
    const shutdown = new AbortController();
    const observations: Array<{ event: string; errorCategory?: string; result?: string }> = [];
    const running = processor.execute(randomUUID(), shutdown.signal, event => observations.push(event));

    await sourceStarted;
    shutdown.abort();
    releaseSource();

    await expect(running).resolves.toBe('RETRY_SCHEDULED');
    expect(observations).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'listing.media.job.failed', errorCategory: 'RETRYABLE_PROVIDER_FAILURE' }),
      expect.objectContaining({ event: 'listing.media.job.completed', result: 'RETRY_SCHEDULED' }),
    ]));
    expect(await dataSource.query(`SELECT state,lease_owner FROM listing.media_processing_jobs WHERE id=$1`,
      [seeded.jobId])).toEqual([{ state: 'PENDING', lease_owner: null }]);
    expect(await dataSource.query('SELECT state FROM listing.media_assets WHERE id=$1', [seeded.assetId]))
      .toEqual([{ state: 'PENDING' }]);
  });
});
