import { randomUUID } from 'node:crypto';

import type { DataSource } from 'typeorm';
import type { S3Client } from '@aws-sdk/client-s3';

import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { AdmitUploadReceipt } from '../../application/admit-upload-receipt';
import {
  ClaimMediaProcessingJob,
  RecordMediaProcessingFailure,
  RenewMediaProcessingJobLease,
} from '../../application/claim-media-processing-job';
import {
  FinalizeListingMediaProcessing,
  type ListingMediaProcessingFinalization,
} from '../../application/finalize-listing-media-processing';
import { PostgresUploadReceiptRecorder } from './postgres-upload-receipt-recorder';
import { PostgresMediaProcessingJobClaimStore } from './postgres-media-processing-job-claim-store';
import { PostgresMediaProcessingJobFinalizer } from './postgres-media-processing-job-finalizer';
import { S3UploadObjectVerifier } from '../storage/s3-upload-object-verifier';

describe('listing media production schema', () => {
  let dataSource: DataSource;
  let dispose: () => Promise<void>;

  beforeAll(async () => {
    ({ dataSource, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(dataSource);
  });

  afterAll(async () => {
    if (dispose) await dispose();
  });

  async function createListingFixture(): Promise<{
    listingId: string;
    ownerId: string;
    manifestId: string;
  }> {
    const queryRunner = dataSource.createQueryRunner();
    await queryRunner.connect();
    try {
      const ownerId = randomUUID();
      const sellerId = randomUUID();
      const listingId = randomUUID();
      const manifestId = randomUUID();
      await queryRunner.query('INSERT INTO identity.users (id) VALUES ($1)', [ownerId]);

      await queryRunner.startTransaction();
      await queryRunner.query(
        `INSERT INTO seller.seller_profiles (id, user_id, current_profile_version)
         VALUES ($1, $2, 1)`, [sellerId, ownerId],
      );
      await queryRunner.query(
        `INSERT INTO seller.seller_profile_versions
          (seller_id, version, fake_display_name, fake_description)
         VALUES ($1, 1, 'Fixture seller', 'Fixture seller description')`, [sellerId],
      );
      await queryRunner.commitTransaction();

      await queryRunner.startTransaction();
      await queryRunner.query(
        `INSERT INTO listing.listings
          (id, seller_id, seller_user_id, current_version, status)
         VALUES ($1, $2, $3, 1, 'DRAFT')`, [listingId, sellerId, ownerId],
      );
      await queryRunner.query(
        `INSERT INTO listing.listing_versions
          (listing_id, version, title, description, category_code, condition_code)
         VALUES ($1, 1, 'Fixture listing', 'Fixture description', 'electronics', 'used-good')`, [listingId],
      );
      await queryRunner.commitTransaction();
      await queryRunner.query(
        `INSERT INTO listing.media_manifests
          (id, listing_id, listing_version, owner_user_id)
         VALUES ($1, $2, 1, $3)`, [manifestId, listingId, ownerId],
      );
      return { listingId, ownerId, manifestId };
    } catch (error) {
      if (queryRunner.isTransactionActive) await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async function createReadyAsset(fixture: {
    listingId: string;
    ownerId: string;
    manifestId: string;
  }): Promise<string> {
    const intentId = randomUUID();
    const assetId = randomUUID();
    const sha256 = 'a'.repeat(64);
    await dataSource.query(
      `INSERT INTO listing.media_upload_intents
        (id, owner_user_id, listing_id, listing_version, manifest_id, expected_manifest_revision,
         quarantine_bucket, quarantine_key, expected_bytes, expected_content_type, expected_sha256,
         state, expires_at, source_version_id, source_sha256, storage_completed_at, admitted_at,
         processing_deadline)
       VALUES ($1, $2, $3, 1, $4, 1, 'quarantine-fixture', $5, 1, 'image/png', $6,
         'ADMITTED', clock_timestamp() + interval '10 minutes', $7, $6, clock_timestamp(),
         clock_timestamp(), clock_timestamp() + interval '1 hour')`,
      [intentId, fixture.ownerId, fixture.listingId, fixture.manifestId, `uploads/${intentId}`, sha256,
        `source-${intentId}`],
    );
    await dataSource.query(
      `INSERT INTO listing.media_assets
        (id, upload_intent_id, owner_user_id, listing_id, source_bucket, source_key,
         source_version_id, source_sha256, original_bytes, detected_content_type, width, height,
         processor_version, state)
       VALUES ($1, $2, $3, $4, 'quarantine-fixture', $5, $6, $7, 1, 'image/png', 1, 1,
         'fixture-processor', 'READY')`,
      [assetId, intentId, fixture.ownerId, fixture.listingId, `uploads/${intentId}`, `source-${intentId}`, sha256],
    );
    return assetId;
  }

  async function createReservedIntent(fixture: {
    listingId: string;
    ownerId: string;
    manifestId: string;
  }): Promise<{ intentId: string; key: string; sha256: string; bytes: number }> {
    const intentId = randomUUID();
    const key = `uploads/${intentId}`;
    const sha256 = 'd'.repeat(64);
    const bytes = 128;
    await dataSource.query(`INSERT INTO listing.media_upload_intents
      (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
       quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,expires_at)
      VALUES($1,$2,$3,1,$4,1,'quarantine-fixture',$5,$6,'image/png',$7,'RESERVED',
       clock_timestamp()+interval '10 minutes')`,
    [intentId, fixture.ownerId, fixture.listingId, fixture.manifestId, key, bytes, sha256]);
    return { intentId, key, sha256, bytes };
  }

  async function createPendingProcessingJob(fixture: {
    listingId: string;
    ownerId: string;
    manifestId: string;
  }): Promise<string> {
    const intent = await createReservedIntent(fixture);
    const versionId = `version-${intent.intentId}`;
    const send = jest.fn().mockResolvedValue({ VersionId: versionId, ContentLength: intent.bytes,
      ChecksumSHA256: Buffer.from(intent.sha256, 'hex').toString('base64'),
      ChecksumType: 'FULL_OBJECT', DeleteMarker: false });
    const recorder = new PostgresUploadReceiptRecorder(dataSource);
    const admission = new AdmitUploadReceipt(recorder,
      new S3UploadObjectVerifier({ send } as unknown as S3Client), recorder);
    await expect(admission.execute({ bucket: 'quarantine-fixture', key: intent.key,
      versionId, eventTime: new Date().toISOString() })).resolves.toBe('ADMITTED');
    const [job] = await dataSource.query('SELECT id FROM listing.media_processing_jobs WHERE intent_id=$1',
      [intent.intentId]) as Array<{ id: string }>;
    return job.id;
  }

  async function claimIsolatedJob(fixture: { listingId: string; ownerId: string; manifestId: string }) {
    const jobId = await createPendingProcessingJob(fixture);
    await dataSource.query(`UPDATE listing.media_processing_jobs
      SET available_at=clock_timestamp()+interval '1 hour' WHERE id<>$1 AND state='PENDING'`, [jobId]);
    const claimed = await new ClaimMediaProcessingJob(new PostgresMediaProcessingJobClaimStore(dataSource))
      .execute(randomUUID());
    expect(claimed?.id).toBe(jobId);
    return claimed!;
  }

  function finalizationFor(claimed: NonNullable<Awaited<ReturnType<typeof claimIsolatedJob>>>)
    : ListingMediaProcessingFinalization {
    const variants = [
      { name: 'thumbnail' as const, width: 480, height: 240 },
      { name: 'display' as const, width: 1600, height: 800 },
    ].map(variant => ({
      ...variant,
      assetId: claimed.assetId,
      processorVersion: 'sharp-0.35.5-webp-q80-v1',
      bucket: 'processed-fixture',
      key: `${claimed.assetId}/${variant.name}.webp`,
      versionId: `version-${variant.name}`,
      sha256: 'e'.repeat(64),
      sizeBytes: 100,
    }));
    return {
      lease: claimed,
      assetId: claimed.assetId,
      detectedContentType: 'image/jpeg',
      width: 2000,
      height: 1000,
      processorVersion: 'sharp-0.35.5-webp-q80-v1',
      variants,
    };
  }

  async function expectSqlState(operation: Promise<unknown>, code: string): Promise<void> {
    await expect(operation).rejects.toMatchObject({ code });
  }

  async function waitUntilBlocked(pid: number): Promise<void> {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const [{ blocked }]: Array<{ blocked: boolean }> = await dataSource.query(
        'SELECT cardinality(pg_blocking_pids($1::int)) > 0 AS blocked', [pid],
      );
      if (blocked) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(`PostgreSQL backend ${pid} did not block within five seconds.`);
  }

  it('installs durable upload, asset, manifest, job, and quota tables through production migrations', async () => {
    const rows: Array<{ relation_name: string | null }> = await dataSource.query(`
      SELECT to_regclass(name)::text AS relation_name
      FROM unnest(ARRAY[
        'listing.media_upload_intents',
        'listing.media_assets',
        'listing.media_manifests',
        'listing.media_manifest_items',
        'listing.media_processing_jobs',
        'listing.media_owner_quotas'
      ]) AS name
      ORDER BY name
    `);

    expect(rows.map(({ relation_name }) => relation_name)).toEqual([
      'listing.media_assets',
      'listing.media_manifest_items',
      'listing.media_manifests',
      'listing.media_owner_quotas',
      'listing.media_processing_jobs',
      'listing.media_upload_intents',
    ]);
  });

  it('stores an admitted source as PENDING before a decoder has detected its format and dimensions', async () => {
    const fixture = await createListingFixture();
    const intentId = randomUUID();
    const assetId = randomUUID();
    const sourceKey = `uploads/${intentId}`;
    const checksum = 'b'.repeat(64);
    await dataSource.query(`INSERT INTO listing.media_upload_intents
      (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
       quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,
       state,expires_at,source_version_id,source_sha256,storage_completed_at,admitted_at,processing_deadline)
      VALUES($1,$2,$3,1,$4,1,'quarantine-fixture',$5,4,'image/png',$6,'ADMITTED',
       clock_timestamp()+interval '10 minutes',$7,$6,clock_timestamp(),clock_timestamp(),clock_timestamp()+interval '1 hour')`,
    [intentId, fixture.ownerId, fixture.listingId, fixture.manifestId, sourceKey, checksum, `version-${intentId}`]);

    await dataSource.query(`INSERT INTO listing.media_assets
      (id,upload_intent_id,owner_user_id,listing_id,source_bucket,source_key,source_version_id,
       source_sha256,original_bytes,detected_content_type,width,height,processor_version,state)
      VALUES($1,$2,$3,$4,'quarantine-fixture',$5,$6,$7,4,NULL,NULL,NULL,NULL,'PENDING')`,
    [assetId, intentId, fixture.ownerId, fixture.listingId, sourceKey, `version-${intentId}`, checksum]);

    expect(await dataSource.query(`SELECT state,detected_content_type,width,height,processor_version
      FROM listing.media_assets WHERE id=$1`, [assetId])).toEqual([{
      state: 'PENDING', detected_content_type: null, width: null, height: null, processor_version: null,
    }]);

    await expectSqlState(dataSource.query(
      `UPDATE listing.media_assets SET state = 'READY', updated_at = clock_timestamp() WHERE id = $1`,
      [assetId],
    ), '23514');
    expect(await dataSource.query('SELECT state FROM listing.media_assets WHERE id = $1', [assetId]))
      .toEqual([{ state: 'PENDING' }]);
  });

  it('sets the reconciliation cutoff to exactly 24 hours after the upload deadline', async () => {
    const fixture = await createListingFixture();
    const intentId = randomUUID();
    const checksum = 'c'.repeat(64);
    await dataSource.query(`INSERT INTO listing.media_upload_intents
      (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
       quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,expires_at)
      VALUES($1,$2,$3,1,$4,1,'quarantine-fixture',$5,4,'image/png',$6,'RESERVED',
       clock_timestamp()+interval '10 minutes')`,
    [intentId, fixture.ownerId, fixture.listingId, fixture.manifestId, `uploads/${intentId}`, checksum]);

    const [row] = await dataSource.query(`SELECT
      extract(epoch FROM (reconciliation_until - expires_at))::int AS grace_seconds
      FROM listing.media_upload_intents WHERE id=$1`, [intentId]) as Array<{ grace_seconds: number }>;
    expect(row.grace_seconds).toBe(24 * 60 * 60);
  });

  it('admits one exact-version receipt and commits its PENDING asset and processing job atomically', async () => {
    const fixture = await createListingFixture();
    const intent = await createReservedIntent(fixture);
    const versionId = `version-${intent.intentId}`;
    const send = jest.fn().mockResolvedValue({ VersionId: versionId, ContentLength: intent.bytes,
      ChecksumSHA256: Buffer.from(intent.sha256, 'hex').toString('base64'),
      ChecksumType: 'FULL_OBJECT', DeleteMarker: false });
    const recorder = new PostgresUploadReceiptRecorder(dataSource);
    const admission = new AdmitUploadReceipt(recorder,
      new S3UploadObjectVerifier({ send } as unknown as S3Client), recorder);

    const receipt = { bucket: 'quarantine-fixture', key: intent.key, versionId,
      eventTime: new Date(Date.now() + 5_000).toISOString() };
    await expect(admission.execute(receipt)).resolves.toBe('ADMITTED');
    await expect(admission.execute(receipt)).resolves.toBe('DUPLICATE');
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0].input.VersionId).toBe(versionId);

    expect(await dataSource.query(`SELECT state,source_version_id,source_sha256
      FROM listing.media_upload_intents WHERE id=$1`, [intent.intentId])).toEqual([{
      state: 'ADMITTED', source_version_id: versionId, source_sha256: intent.sha256,
    }]);
    expect(await dataSource.query(`SELECT processing_deadline=admitted_at+interval '24 hours' AS exact_window
      FROM listing.media_upload_intents WHERE id=$1`, [intent.intentId])).toEqual([{ exact_window: true }]);
    expect(await dataSource.query(`SELECT state,detected_content_type,width,height
      FROM listing.media_assets WHERE upload_intent_id=$1`, [intent.intentId])).toEqual([{
      state: 'PENDING', detected_content_type: null, width: null, height: null,
    }]);
    expect(await dataSource.query(`SELECT state,source_version_id FROM listing.media_processing_jobs
      WHERE intent_id=$1`, [intent.intentId])).toEqual([{ state: 'PENDING', source_version_id: versionId }]);
  });

  it('allows only one concurrent worker to claim the same ready job', async () => {
    const fixture = await createListingFixture();
    const jobId = await createPendingProcessingJob(fixture);
    await dataSource.query(`UPDATE listing.media_processing_jobs
      SET available_at=clock_timestamp()+interval '1 hour'
      WHERE id<>$1 AND state='PENDING'`, [jobId]);
    const claim = new ClaimMediaProcessingJob(new PostgresMediaProcessingJobClaimStore(dataSource));

    const results = await Promise.all([claim.execute(randomUUID()), claim.execute(randomUUID())]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.find(Boolean)).toMatchObject({ sourceBytes: 128, sourceSha256: 'd'.repeat(64) });
    expect(await dataSource.query('SELECT state FROM listing.media_assets WHERE id=$1',
      [results.find(Boolean)!.assetId])).toEqual([{ state: 'PROCESSING' }]);
    const [job] = await dataSource.query(`SELECT id,state,attempts,lease_owner,lease_until IS NOT NULL AS leased,
      fencing_token::text AS fencing_token FROM listing.media_processing_jobs WHERE id=$1`, [jobId]);
    expect(job).toMatchObject({ id: jobId, state: 'LEASED', attempts: 1, leased: true, fencing_token: '1' });
  });

  it('reclaims an expired lease with a new owner, attempt, and fencing token', async () => {
    const fixture = await createListingFixture();
    const jobId = await createPendingProcessingJob(fixture);
    await dataSource.query(`UPDATE listing.media_processing_jobs
      SET available_at=clock_timestamp()+interval '1 hour'
      WHERE id<>$1 AND state='PENDING'`, [jobId]);
    const claim = new ClaimMediaProcessingJob(new PostgresMediaProcessingJobClaimStore(dataSource));
    const firstWorker = randomUUID();
    const first = await claim.execute(firstWorker);
    expect(first).toMatchObject({ id: jobId, leaseOwner: firstWorker, attempts: 1, fencingToken: '1' });
    await dataSource.query(`UPDATE listing.media_processing_jobs SET lease_until=clock_timestamp()-interval '1 second'
      WHERE id=$1`, [jobId]);

    const secondWorker = randomUUID();
    const reclaimed = await claim.execute(secondWorker);

    expect(reclaimed).toMatchObject({ id: jobId, leaseOwner: secondWorker, attempts: 2, fencingToken: '2' });
  });

  it('renews a live lease using the database clock', async () => {
    const fixture = await createListingFixture();
    const jobId = await createPendingProcessingJob(fixture);
    await dataSource.query(`UPDATE listing.media_processing_jobs
      SET available_at=clock_timestamp()+interval '1 hour' WHERE id<>$1 AND state='PENDING'`, [jobId]);
    const claimed = await new ClaimMediaProcessingJob(new PostgresMediaProcessingJobClaimStore(dataSource))
      .execute(randomUUID());
    const renew = new RenewMediaProcessingJobLease(new PostgresMediaProcessingJobClaimStore(dataSource));

    await expect(renew.execute(claimed!)).resolves.toBe(true);
    expect(await dataSource.query(`SELECT lease_until > clock_timestamp()+interval '59 seconds' AS renewed
      FROM listing.media_processing_jobs WHERE id=$1`, [jobId])).toEqual([{ renewed: true }]);
  });

  it('caps a newly claimed lease at the processing deadline', async () => {
    const fixture = await createListingFixture();
    const jobId = await createPendingProcessingJob(fixture);
    await dataSource.query(`UPDATE listing.media_processing_jobs
      SET available_at=clock_timestamp()+interval '1 hour',
          processing_deadline=clock_timestamp()+interval '30 seconds'
      WHERE id<>$1 AND state='PENDING'`, [jobId]);
    await dataSource.query(`UPDATE listing.media_processing_jobs
      SET processing_deadline=clock_timestamp()+interval '30 seconds' WHERE id=$1`, [jobId]);
    const claim = new ClaimMediaProcessingJob(new PostgresMediaProcessingJobClaimStore(dataSource));

    const lease = await claim.execute(randomUUID());

    expect(await dataSource.query(`SELECT lease_until <= processing_deadline AS capped,
      lease_until > clock_timestamp()+interval '29 seconds' AS usable
      FROM listing.media_processing_jobs WHERE id=$1`, [jobId])).toEqual([{ capped: true, usable: true }]);
    expect(lease).not.toBeNull();
  });

  it('rejects heartbeat from a stale owner after another worker reclaims the job', async () => {
    const fixture = await createListingFixture();
    const jobId = await createPendingProcessingJob(fixture);
    await dataSource.query(`UPDATE listing.media_processing_jobs
      SET available_at=clock_timestamp()+interval '1 hour' WHERE id<>$1 AND state='PENDING'`, [jobId]);
    const claim = new ClaimMediaProcessingJob(new PostgresMediaProcessingJobClaimStore(dataSource));
    const first = await claim.execute(randomUUID());
    await dataSource.query(`UPDATE listing.media_processing_jobs SET lease_until=clock_timestamp()-interval '1 second'
      WHERE id=$1`, [jobId]);
    const second = await claim.execute(randomUUID());
    const renew = new RenewMediaProcessingJobLease(new PostgresMediaProcessingJobClaimStore(dataSource));

    await expect(renew.execute(first!)).resolves.toBe(false);
    expect(second?.fencingToken).not.toBe(first?.fencingToken);
  });

  it('schedules retryable provider failures with the approved first backoff', async () => {
    const fixture = await createListingFixture();
    const jobId = await createPendingProcessingJob(fixture);
    await dataSource.query(`UPDATE listing.media_processing_jobs
      SET available_at=clock_timestamp()+interval '1 hour' WHERE id<>$1 AND state='PENDING'`, [jobId]);
    const claimed = await new ClaimMediaProcessingJob(new PostgresMediaProcessingJobClaimStore(dataSource))
      .execute(randomUUID());
    const failures = new RecordMediaProcessingFailure(new PostgresMediaProcessingJobClaimStore(dataSource));

    await expect(failures.execute(claimed!, 'RETRYABLE_PROVIDER_FAILURE', claimed!.attempts))
      .resolves.toBe('RETRY_SCHEDULED');
    expect(await dataSource.query(`SELECT state FROM listing.media_assets WHERE id=$1`, [claimed!.assetId]))
      .toEqual([{ state: 'PENDING' }]);
    expect(await dataSource.query(`SELECT state,attempts,lease_owner,lease_until,
      available_at BETWEEN clock_timestamp()+interval '4 seconds' AND clock_timestamp()+interval '5 seconds' AS delayed
      FROM listing.media_processing_jobs WHERE id=$1`, [jobId])).toEqual([{
      state: 'PENDING', attempts: 1, lease_owner: null, lease_until: null, delayed: true,
    }]);
  });

  it('makes invalid image failures terminal and clears lease ownership', async () => {
    const fixture = await createListingFixture();
    const jobId = await createPendingProcessingJob(fixture);
    await dataSource.query(`UPDATE listing.media_processing_jobs
      SET available_at=clock_timestamp()+interval '1 hour' WHERE id<>$1 AND state='PENDING'`, [jobId]);
    const claimed = await new ClaimMediaProcessingJob(new PostgresMediaProcessingJobClaimStore(dataSource))
      .execute(randomUUID());
    const failures = new RecordMediaProcessingFailure(new PostgresMediaProcessingJobClaimStore(dataSource));

    await expect(failures.execute(claimed!, 'INVALID_IMAGE', claimed!.attempts)).resolves.toBe('TERMINAL_FAILURE');
    expect(await dataSource.query(`SELECT state,terminal_reason,lease_owner,lease_until
      FROM listing.media_processing_jobs WHERE id=$1`, [jobId])).toEqual([{
      state: 'TERMINAL_FAILURE', terminal_reason: 'INVALID_IMAGE', lease_owner: null, lease_until: null,
    }]);
    expect(await dataSource.query('SELECT state FROM listing.media_assets WHERE id=$1', [claimed!.assetId]))
      .toEqual([{ state: 'REJECTED' }]);
  });

  it('terminates a retryable provider failure after the fifth attempt', async () => {
    const fixture = await createListingFixture();
    const jobId = await createPendingProcessingJob(fixture);
    await dataSource.query(`UPDATE listing.media_processing_jobs
      SET available_at=clock_timestamp()+interval '1 hour' WHERE id<>$1 AND state='PENDING'`, [jobId]);
    await dataSource.query('UPDATE listing.media_processing_jobs SET attempts=4 WHERE id=$1', [jobId]);
    const claimed = await new ClaimMediaProcessingJob(new PostgresMediaProcessingJobClaimStore(dataSource))
      .execute(randomUUID());
    const failures = new RecordMediaProcessingFailure(new PostgresMediaProcessingJobClaimStore(dataSource));

    await expect(failures.execute(claimed!, 'RETRYABLE_PROVIDER_FAILURE', claimed!.attempts))
      .resolves.toBe('TERMINAL_FAILURE');
    expect(await dataSource.query(`SELECT state,attempts,terminal_reason FROM listing.media_processing_jobs
      WHERE id=$1`, [jobId])).toEqual([{
      state: 'TERMINAL_FAILURE', attempts: 5, terminal_reason: 'ATTEMPTS_EXHAUSTED',
    }]);
    expect(await dataSource.query('SELECT state FROM listing.media_assets WHERE id=$1', [claimed!.assetId]))
      .toEqual([{ state: 'REJECTED' }]);
  });

  it('finalizes both stored variants and auto-attaches only to the still-current mutable manifest', async () => {
    const fixture = await createListingFixture();
    const claimed = await claimIsolatedJob(fixture);
    const finalize = new FinalizeListingMediaProcessing(new PostgresMediaProcessingJobFinalizer(dataSource));

    await expect(finalize.execute(finalizationFor(claimed))).resolves.toBe('READY_AND_ATTACHED');

    expect(await dataSource.query(`SELECT state,detected_content_type,width,height,processor_version
      FROM listing.media_assets WHERE id=$1`, [claimed.assetId])).toEqual([{
      state: 'READY', detected_content_type: 'image/jpeg', width: 2000, height: 1000,
      processor_version: 'sharp-0.35.5-webp-q80-v1',
    }]);
    expect(await dataSource.query(`SELECT variant,object_version_id FROM listing.media_asset_variants
      WHERE asset_id=$1 ORDER BY variant`, [claimed.assetId])).toEqual([
      { variant: 'DETAIL', object_version_id: 'version-display' },
      { variant: 'THUMBNAIL', object_version_id: 'version-thumbnail' },
    ]);
    expect(await dataSource.query(`SELECT i.position,m.revision::text AS revision
      FROM listing.media_manifest_items i JOIN listing.media_manifests m ON m.id=i.manifest_id
      WHERE i.asset_id=$1`, [claimed.assetId])).toEqual([{ position: 0, revision: '2' }]);
    expect(await dataSource.query(`SELECT state,lease_owner,lease_until FROM listing.media_processing_jobs
      WHERE id=$1`, [claimed.id])).toEqual([{ state: 'SUCCEEDED', lease_owner: null, lease_until: null }]);
    await expect(finalize.execute(finalizationFor(claimed))).resolves.toBe('READY_AND_ATTACHED');
    expect(await dataSource.query('SELECT count(*)::int AS count FROM listing.media_asset_variants WHERE asset_id=$1',
      [claimed.assetId])).toEqual([{ count: 2 }]);
  });

  it('does not let a reclaimed stale fence finalize after another worker owns the job', async () => {
    const fixture = await createListingFixture();
    const claimed = await claimIsolatedJob(fixture);
    await dataSource.query(`UPDATE listing.media_processing_jobs SET lease_until=clock_timestamp()-interval '1 second'
      WHERE id=$1`, [claimed.id]);
    await new ClaimMediaProcessingJob(new PostgresMediaProcessingJobClaimStore(dataSource)).execute(randomUUID());
    const finalize = new FinalizeListingMediaProcessing(new PostgresMediaProcessingJobFinalizer(dataSource));

    await expect(finalize.execute(finalizationFor(claimed))).resolves.toBe('STALE_LEASE');
    expect(await dataSource.query('SELECT state FROM listing.media_assets WHERE id=$1', [claimed.assetId]))
      .toEqual([{ state: 'PROCESSING' }]);
    expect(await dataSource.query('SELECT count(*)::int AS count FROM listing.media_asset_variants WHERE asset_id=$1',
      [claimed.assetId])).toEqual([{ count: 0 }]);
  });

  it('keeps a completed asset selectable but does not mutate a superseded listing version', async () => {
    const fixture = await createListingFixture();
    const claimed = await claimIsolatedJob(fixture);
    await dataSource.query(`INSERT INTO listing.listing_versions
      (listing_id,version,title,description,category_code,condition_code)
      VALUES($1,2,'Changed version','Changed description','electronics','used-good')`, [fixture.listingId]);
    await dataSource.query('UPDATE listing.listings SET current_version=2,version=2 WHERE id=$1', [fixture.listingId]);
    await dataSource.query(`UPDATE listing.media_manifests SET is_current=false
      WHERE listing_id=$1 AND listing_version=1`, [fixture.listingId]);

    const finalize = new FinalizeListingMediaProcessing(new PostgresMediaProcessingJobFinalizer(dataSource));
    await expect(finalize.execute(finalizationFor(claimed))).resolves.toBe('READY_UNATTACHED');
    expect(await dataSource.query('SELECT state FROM listing.media_assets WHERE id=$1', [claimed.assetId]))
      .toEqual([{ state: 'READY' }]);
    expect(await dataSource.query('SELECT count(*)::int AS count FROM listing.media_manifest_items WHERE asset_id=$1',
      [claimed.assetId])).toEqual([{ count: 0 }]);
  });

  it('rolls back asset, variants, manifest and job together when a variant row cannot be persisted', async () => {
    const fixture = await createListingFixture();
    const claimed = await claimIsolatedJob(fixture);
    await dataSource.query(`CREATE FUNCTION listing.reject_media_variant_fixture()
      RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture variant failure'; END $$`);
    await dataSource.query(`CREATE TRIGGER trg_reject_media_variant_fixture
      BEFORE INSERT ON listing.media_asset_variants FOR EACH ROW
      EXECUTE FUNCTION listing.reject_media_variant_fixture()`);
    try {
      const finalize = new FinalizeListingMediaProcessing(new PostgresMediaProcessingJobFinalizer(dataSource));
      await expect(finalize.execute(finalizationFor(claimed))).rejects.toThrow('fixture variant failure');
      expect(await dataSource.query('SELECT state FROM listing.media_assets WHERE id=$1', [claimed.assetId]))
        .toEqual([{ state: 'PROCESSING' }]);
      expect(await dataSource.query(`SELECT state,lease_owner FROM listing.media_processing_jobs WHERE id=$1`,
        [claimed.id])).toEqual([{ state: 'LEASED', lease_owner: claimed.leaseOwner }]);
      expect(await dataSource.query('SELECT revision::text AS revision FROM listing.media_manifests WHERE id=$1',
        [fixture.manifestId])).toEqual([{ revision: '1' }]);
      expect(await dataSource.query('SELECT count(*)::int AS count FROM listing.media_asset_variants WHERE asset_id=$1',
        [claimed.assetId])).toEqual([{ count: 0 }]);
    } finally {
      await dataSource.query('DROP TRIGGER trg_reject_media_variant_fixture ON listing.media_asset_variants');
      await dataSource.query('DROP FUNCTION listing.reject_media_variant_fixture()');
    }
  });

  it('keeps a missing exact version in reconciliation without creating an asset or job', async () => {
    const fixture = await createListingFixture();
    const intent = await createReservedIntent(fixture);
    const missing = Object.assign(new Error('not found'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
    const recorder = new PostgresUploadReceiptRecorder(dataSource);
    const admission = new AdmitUploadReceipt(recorder,
      new S3UploadObjectVerifier({ send: jest.fn().mockRejectedValue(missing) } as unknown as S3Client), recorder);

    await expect(admission.execute({ bucket: 'quarantine-fixture', key: intent.key,
      versionId: 'event-version', eventTime: new Date().toISOString() })).resolves.toBe('PENDING');
    expect(await dataSource.query('SELECT state FROM listing.media_upload_intents WHERE id=$1', [intent.intentId]))
      .toEqual([{ state: 'RECONCILIATION_PENDING' }]);
    expect(await dataSource.query('SELECT count(*)::int AS count FROM listing.media_assets WHERE upload_intent_id=$1',
      [intent.intentId])).toEqual([{ count: 0 }]);
    expect(await dataSource.query('SELECT count(*)::int AS count FROM listing.media_processing_jobs WHERE intent_id=$1',
      [intent.intentId])).toEqual([{ count: 0 }]);
  });

  it('rejects completion at the exclusive upload deadline without persisting media', async () => {
    const fixture = await createListingFixture();
    const intent = await createReservedIntent(fixture);
    await dataSource.query(`UPDATE listing.media_upload_intents
      SET created_at=clock_timestamp()-interval '2 minutes',
          expires_at=date_trunc('milliseconds',clock_timestamp())+interval '10 minutes'
      WHERE id=$1`, [intent.intentId]);
    const [deadline] = await dataSource.query(
      'SELECT expires_at::text AS expires_at FROM listing.media_upload_intents WHERE id=$1', [intent.intentId],
    ) as Array<{ expires_at: string }>;
    const versionId = `version-${intent.intentId}`;
    const send = jest.fn().mockResolvedValue({ VersionId: versionId, ContentLength: intent.bytes,
      ChecksumSHA256: Buffer.from(intent.sha256, 'hex').toString('base64'),
      ChecksumType: 'FULL_OBJECT', DeleteMarker: false });
    const recorder = new PostgresUploadReceiptRecorder(dataSource);
    const admission = new AdmitUploadReceipt(recorder,
      new S3UploadObjectVerifier({ send } as unknown as S3Client), recorder);

    await expect(admission.execute({ bucket: 'quarantine-fixture', key: intent.key,
      versionId, eventTime: new Date(deadline.expires_at).toISOString() })).resolves.toBe('EXPIRED');
    expect(await dataSource.query('SELECT state FROM listing.media_upload_intents WHERE id=$1', [intent.intentId]))
      .toEqual([{ state: 'EXPIRED' }]);
    expect(await dataSource.query('SELECT count(*)::int AS count FROM listing.media_assets WHERE upload_intent_id=$1',
      [intent.intentId])).toEqual([{ count: 0 }]);
  });

  it('compares trusted completion time to the PostgreSQL deadline without losing sub-millisecond precision', async () => {
    const fixture = await createListingFixture();
    const intent = await createReservedIntent(fixture);
    await dataSource.query(`UPDATE listing.media_upload_intents
      SET created_at=clock_timestamp()-interval '2 minutes',
          expires_at=date_trunc('milliseconds',clock_timestamp())-interval '500 microseconds'
      WHERE id=$1`, [intent.intentId]);
    const [times] = await dataSource.query(`SELECT
      to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at,
      to_char((expires_at-interval '250 microseconds') AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS event_time
      FROM listing.media_upload_intents WHERE id=$1`, [intent.intentId]) as
      Array<{ expires_at: string; event_time: string }>;
    const versionId = `version-${intent.intentId}`;
    const send = jest.fn().mockResolvedValue({ VersionId: versionId, ContentLength: intent.bytes,
      ChecksumSHA256: Buffer.from(intent.sha256, 'hex').toString('base64'),
      ChecksumType: 'FULL_OBJECT', DeleteMarker: false });
    const recorder = new PostgresUploadReceiptRecorder(dataSource);
    const admission = new AdmitUploadReceipt(recorder,
      new S3UploadObjectVerifier({ send } as unknown as S3Client), recorder);

    await expect(admission.execute({ bucket: 'quarantine-fixture', key: intent.key,
      versionId, eventTime: times.event_time })).resolves.toBe('ADMITTED');
  });

  it('admits a storage-verified upload completed before its deadline when its receipt is reconciled after the 24-hour cutoff', async () => {
    const fixture = await createListingFixture();
    const intent = await createReservedIntent(fixture);
    await dataSource.query(`UPDATE listing.media_upload_intents
      SET created_at=clock_timestamp()-interval '25 hours 10 minutes',
          expires_at=clock_timestamp()-interval '25 hours 1 minute',updated_at=clock_timestamp()
      WHERE id=$1`, [intent.intentId]);
    const [deadline] = await dataSource.query(
      'SELECT expires_at::text AS expires_at FROM listing.media_upload_intents WHERE id=$1', [intent.intentId],
    ) as Array<{ expires_at: string }>;
    const versionId = `version-${intent.intentId}`;
    const send = jest.fn().mockResolvedValue({ VersionId: versionId, ContentLength: intent.bytes,
      ChecksumSHA256: Buffer.from(intent.sha256, 'hex').toString('base64'),
      ChecksumType: 'FULL_OBJECT', DeleteMarker: false });
    const recorder = new PostgresUploadReceiptRecorder(dataSource);
    const admission = new AdmitUploadReceipt(recorder,
      new S3UploadObjectVerifier({ send } as unknown as S3Client), recorder);

    await expect(admission.execute({ bucket: 'quarantine-fixture', key: intent.key,
      versionId, eventTime: new Date(Date.parse(deadline.expires_at) - 1000).toISOString() }))
      .resolves.toBe('ADMITTED');
    expect(await dataSource.query('SELECT state FROM listing.media_upload_intents WHERE id=$1', [intent.intentId]))
      .toEqual([{ state: 'ADMITTED' }]);
  });

  it('expires a storage-verified receipt whose trusted completion time is after the upload deadline', async () => {
    const fixture = await createListingFixture();
    const intent = await createReservedIntent(fixture);
    await dataSource.query(`UPDATE listing.media_upload_intents
      SET created_at=clock_timestamp()-interval '25 hours 10 minutes',
          expires_at=clock_timestamp()-interval '25 hours 1 minute',updated_at=clock_timestamp()
      WHERE id=$1`, [intent.intentId]);
    const [deadline] = await dataSource.query(
      'SELECT expires_at::text AS expires_at FROM listing.media_upload_intents WHERE id=$1', [intent.intentId],
    ) as Array<{ expires_at: string }>;
    const versionId = `version-${intent.intentId}`;
    const send = jest.fn().mockResolvedValue({ VersionId: versionId, ContentLength: intent.bytes,
      ChecksumSHA256: Buffer.from(intent.sha256, 'hex').toString('base64'),
      ChecksumType: 'FULL_OBJECT', DeleteMarker: false });
    const recorder = new PostgresUploadReceiptRecorder(dataSource);
    const admission = new AdmitUploadReceipt(recorder,
      new S3UploadObjectVerifier({ send } as unknown as S3Client), recorder);

    await expect(admission.execute({ bucket: 'quarantine-fixture', key: intent.key,
      versionId, eventTime: new Date(Date.parse(deadline.expires_at) + 1000).toISOString() }))
      .resolves.toBe('EXPIRED');
    expect(await dataSource.query('SELECT state FROM listing.media_upload_intents WHERE id=$1', [intent.intentId]))
      .toEqual([{ state: 'EXPIRED' }]);
    expect(await dataSource.query('SELECT count(*)::int AS count FROM listing.media_processing_jobs WHERE intent_id=$1',
      [intent.intentId])).toEqual([{ count: 0 }]);
  });

  it('rolls back intent admission and asset creation if durable job insertion fails', async () => {
    const fixture = await createListingFixture();
    const intent = await createReservedIntent(fixture);
    const versionId = `version-${intent.intentId}`;
    const send = jest.fn().mockResolvedValue({ VersionId: versionId, ContentLength: intent.bytes,
      ChecksumSHA256: Buffer.from(intent.sha256, 'hex').toString('base64'),
      ChecksumType: 'FULL_OBJECT', DeleteMarker: false });
    const recorder = new PostgresUploadReceiptRecorder(dataSource);
    const admission = new AdmitUploadReceipt(recorder,
      new S3UploadObjectVerifier({ send } as unknown as S3Client), recorder);
    await dataSource.query(`CREATE FUNCTION listing.reject_media_job_fixture()
      RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        RAISE EXCEPTION 'fixture job insertion failure';
      END $$`);
    await dataSource.query(`CREATE TRIGGER trg_reject_media_job_fixture BEFORE INSERT
      ON listing.media_processing_jobs FOR EACH ROW EXECUTE FUNCTION listing.reject_media_job_fixture()`);

    try {
      await expect(admission.execute({ bucket: 'quarantine-fixture', key: intent.key,
        versionId, eventTime: new Date().toISOString() })).rejects.toThrow('fixture job insertion failure');
      expect(await dataSource.query('SELECT state FROM listing.media_upload_intents WHERE id=$1', [intent.intentId]))
        .toEqual([{ state: 'RESERVED' }]);
      expect(await dataSource.query('SELECT count(*)::int AS count FROM listing.media_assets WHERE upload_intent_id=$1',
        [intent.intentId])).toEqual([{ count: 0 }]);
    } finally {
      await dataSource.query('DROP TRIGGER trg_reject_media_job_fixture ON listing.media_processing_jobs');
      await dataSource.query('DROP FUNCTION listing.reject_media_job_fixture()');
    }
  });

  it('backfills pre-existing listing versions and fails closed without discarding legacy media rows', async () => {
    const migrationDb = await createDisposableTestDatabase();
    try {
      const migrations = migrationDb.dataSource.migrations;
      const mediaMigration = migrations.find(migration => migration.name === 'CreateListingMediaFoundation1795130000000');
      const cancellationMigration = migrations.find(migration => migration.name === 'AddListingUploadCancellation1795200000000');
      const snapshotMigration = migrations.find(migration => migration.name === 'FreezeSubmittedListingSnapshots1795400000000');
      expect(mediaMigration).toBeDefined();
      expect(cancellationMigration).toBeDefined();
      expect(snapshotMigration).toBeDefined();
      Object.defineProperty(migrationDb.dataSource, 'migrations', {
        value: migrations.filter(migration => migration !== mediaMigration && migration !== cancellationMigration &&
          migration !== snapshotMigration), writable: true,
      });
      await runMigrationsWithAdvisoryLock(migrationDb.dataSource);

      const ownerId = randomUUID();
      const sellerId = randomUUID();
      const listingId = randomUUID();
      await migrationDb.dataSource.query('INSERT INTO identity.users(id) VALUES($1)', [ownerId]);
      const queryRunner = migrationDb.dataSource.createQueryRunner();
      await queryRunner.connect();
      await queryRunner.startTransaction();
      await queryRunner.query(`INSERT INTO seller.seller_profiles(id,user_id,current_profile_version)
        VALUES($1,$2,1)`, [sellerId, ownerId]);
      await queryRunner.query(`INSERT INTO seller.seller_profile_versions
        (seller_id,version,fake_display_name,fake_description) VALUES($1,1,'Fixture seller','Migration fixture')`,
      [sellerId]);
      await queryRunner.query(`INSERT INTO listing.listings
        (id,seller_id,seller_user_id,current_version,status) VALUES($1,$2,$3,2,'REJECTED')`,
      [listingId, sellerId, ownerId]);
      await queryRunner.query(`INSERT INTO listing.listing_versions
        (listing_id,version,title,description,category_code,condition_code,submitted_at)
        VALUES($1,1,'Original title','Original listing description','electronics','used-good',clock_timestamp()+interval '1 second'),
              ($1,2,'Current title','Current listing description','electronics','used-good',NULL)`, [listingId]);
      await queryRunner.commitTransaction();
      await queryRunner.release();

      Object.defineProperty(migrationDb.dataSource, 'migrations', {
        value: [mediaMigration], writable: true,
      });
      await expect(runMigrationsWithAdvisoryLock(migrationDb.dataSource)).resolves.toHaveLength(1);
      expect(await migrationDb.dataSource.query(`SELECT listing_version::text AS listing_version,
          state,is_current FROM listing.media_manifests WHERE listing_id=$1 ORDER BY listing_version`, [listingId]))
        .toEqual([
          { listing_version: '1', state: 'SUBMITTED', is_current: false },
          { listing_version: '2', state: 'DRAFT', is_current: true },
        ]);

      const legacyId = randomUUID();
      await migrationDb.dataSource.query(`INSERT INTO listing.listing_media
        (id,listing_id,listing_version,object_key,processing_state,position)
        VALUES($1,$2,1,$3,'UPLOADED',0)`, [legacyId, listingId, `legacy/${legacyId}`]);
      const migrationRunner = migrationDb.dataSource.createQueryRunner();
      await migrationRunner.connect();
      await migrationRunner.startTransaction();
      await expect(mediaMigration?.up(migrationRunner)).rejects.toThrow(
        'Legacy listing media rows require an audited migration',
      );
      await migrationRunner.rollbackTransaction();
      await migrationRunner.release();
      expect(await migrationDb.dataSource.query('SELECT id,object_key FROM listing.listing_media WHERE id=$1', [legacyId]))
        .toEqual([{ id: legacyId, object_key: `legacy/${legacyId}` }]);
    } finally {
      await migrationDb.dispose();
    }
  }, 20000);

  it('rejects a new manifest reference after an asset has entered the deletion tombstone', async () => {
    const fixture = await createListingFixture();
    const assetId = await createReadyAsset(fixture);
    await dataSource.query(
      `UPDATE listing.media_assets
       SET state = 'DELETING', deletion_started_at = clock_timestamp(), updated_at = clock_timestamp()
       WHERE id = $1`, [assetId],
    );

    await expectSqlState(dataSource.query(
      `INSERT INTO listing.media_manifest_items
        (id, manifest_id, listing_id, listing_version, owner_user_id, asset_id, position)
       VALUES ($1, $2, $3, 1, $4, $5, 0)`,
      [randomUUID(), fixture.manifestId, fixture.listingId, fixture.ownerId, assetId],
    ), '23514');
    expect(await dataSource.query(
      'SELECT count(*)::int AS count FROM listing.media_manifest_items WHERE asset_id = $1', [assetId],
    )).toEqual([{ count: 0 }]);
  });

  it('freezes a submitted manifest and its READY asset references', async () => {
    const fixture = await createListingFixture();
    const assetId = await createReadyAsset(fixture);
    const itemId = randomUUID();
    await dataSource.query(
      `INSERT INTO listing.media_manifest_items
        (id, manifest_id, listing_id, listing_version, owner_user_id, asset_id, position)
       VALUES ($1, $2, $3, 1, $4, $5, 0)`,
      [itemId, fixture.manifestId, fixture.listingId, fixture.ownerId, assetId],
    );
    await dataSource.query(
      `UPDATE listing.media_manifests
       SET state = 'SUBMITTED', submitted_at = clock_timestamp()
       WHERE id = $1`, [fixture.manifestId],
    );

    await expectSqlState(dataSource.query(
      'DELETE FROM listing.media_manifest_items WHERE id = $1', [itemId],
    ), '23514');
    await expectSqlState(dataSource.query(
      `UPDATE listing.media_assets
       SET state = 'DELETING', deletion_started_at = clock_timestamp(), updated_at = clock_timestamp()
       WHERE id = $1`, [assetId],
    ), '23514');
    expect(await dataSource.query(
      'SELECT state, submitted_at IS NOT NULL AS submitted FROM listing.media_manifests WHERE id = $1',
      [fixture.manifestId],
    )).toEqual([{ state: 'SUBMITTED', submitted: true }]);
  });

  it('rejects a second submitted snapshot for the same listing version', async () => {
    const fixture = await createListingFixture();
    const assetId = await createReadyAsset(fixture);
    await dataSource.query(`INSERT INTO listing.media_manifest_items
      (id,manifest_id,listing_id,listing_version,owner_user_id,asset_id,position)
      VALUES($1,$2,$3,1,$4,$5,0)`, [randomUUID(), fixture.manifestId, fixture.listingId, fixture.ownerId, assetId]);
    await dataSource.query(`UPDATE listing.media_manifests SET state='SUBMITTED',submitted_at=clock_timestamp()
      WHERE id=$1`, [fixture.manifestId]);

    const secondManifestId = randomUUID();
    await dataSource.query(`INSERT INTO listing.media_manifests
      (id,listing_id,listing_version,owner_user_id,revision,state,is_current)
      VALUES($1,$2,1,$3,2,'DRAFT',false)`, [secondManifestId, fixture.listingId, fixture.ownerId]);
    await dataSource.query(`INSERT INTO listing.media_manifest_items
      (id,manifest_id,listing_id,listing_version,owner_user_id,asset_id,position)
      VALUES($1,$2,$3,1,$4,$5,0)`, [randomUUID(), secondManifestId, fixture.listingId, fixture.ownerId, assetId]);

    await expectSqlState(dataSource.query(`UPDATE listing.media_manifests
      SET state='SUBMITTED',submitted_at=clock_timestamp() WHERE id=$1`, [secondManifestId]), '23505');
    expect(await dataSource.query('SELECT state FROM listing.media_manifests WHERE id=$1', [secondManifestId]))
      .toEqual([{ state: 'DRAFT' }]);
  });

  it('rejects rewriting submitted manifest metadata while allowing current snapshot retirement', async () => {
    const fixture = await createListingFixture();
    const assetId = await createReadyAsset(fixture);
    await dataSource.query(`INSERT INTO listing.media_manifest_items
      (id,manifest_id,listing_id,listing_version,owner_user_id,asset_id,position)
      VALUES($1,$2,$3,1,$4,$5,0)`, [randomUUID(), fixture.manifestId, fixture.listingId, fixture.ownerId, assetId]);
    await dataSource.query(`UPDATE listing.media_manifests SET state='SUBMITTED',submitted_at=clock_timestamp()
      WHERE id=$1`, [fixture.manifestId]);

    await expectSqlState(dataSource.query(`UPDATE listing.media_manifests
      SET revision=revision+1 WHERE id=$1`, [fixture.manifestId]), '23514');
    await expectSqlState(dataSource.query(`UPDATE listing.media_manifests
      SET state='DRAFT',submitted_at=NULL WHERE id=$1`, [fixture.manifestId]), '23514');

    await dataSource.query('UPDATE listing.media_manifests SET is_current=false WHERE id=$1', [fixture.manifestId]);
    expect(await dataSource.query('SELECT state,is_current FROM listing.media_manifests WHERE id=$1', [fixture.manifestId]))
      .toEqual([{ state: 'SUBMITTED', is_current: false }]);
  });

  it('rejects direct insertion of a submitted manifest outside the draft transition', async () => {
    const fixture = await createListingFixture();
    await expectSqlState(dataSource.query(`INSERT INTO listing.media_manifests
      (id,listing_id,listing_version,owner_user_id,revision,state,is_current,submitted_at)
      VALUES($1,$2,1,$3,2,'SUBMITTED',false,clock_timestamp())`,
    [randomUUID(), fixture.listingId, fixture.ownerId]), '23514');
  });

  it('freezes submitted listing version content and submission timestamp', async () => {
    const fixture = await createListingFixture();
    await dataSource.query(`UPDATE listing.listing_versions SET submitted_at=clock_timestamp()
      WHERE listing_id=$1 AND version=1`, [fixture.listingId]);

    await expectSqlState(dataSource.query(`UPDATE listing.listing_versions SET title='Rewritten after review'
      WHERE listing_id=$1 AND version=1`, [fixture.listingId]), '23514');
    await expectSqlState(dataSource.query(`UPDATE listing.listing_versions SET submitted_at=NULL
      WHERE listing_id=$1 AND version=1`, [fixture.listingId]), '23514');
    expect(await dataSource.query(`SELECT title,submitted_at IS NOT NULL AS submitted
      FROM listing.listing_versions WHERE listing_id=$1 AND version=1`, [fixture.listingId]))
      .toEqual([{ title: 'Fixture listing', submitted: true }]);
  });

  it('rejects submission of an empty media manifest', async () => {
    const fixture = await createListingFixture();

    await expectSqlState(dataSource.query(
      `UPDATE listing.media_manifests
       SET state = 'SUBMITTED', submitted_at = clock_timestamp()
       WHERE id = $1`, [fixture.manifestId],
    ), '23514');
    expect(await dataSource.query(
      'SELECT state, submitted_at FROM listing.media_manifests WHERE id = $1', [fixture.manifestId],
    )).toEqual([{ state: 'DRAFT', submitted_at: null }]);
  });

  it('serializes cleanup behind a manifest writer and rechecks the committed reference', async () => {
    const fixture = await createListingFixture();
    const assetId = await createReadyAsset(fixture);
    const writer = dataSource.createQueryRunner();
    const cleaner = dataSource.createQueryRunner();
    await writer.connect();
    await cleaner.connect();
    await writer.startTransaction();
    await cleaner.startTransaction();
    try {
      await writer.query(
        `INSERT INTO listing.media_manifest_items
          (id, manifest_id, listing_id, listing_version, owner_user_id, asset_id, position)
         VALUES ($1, $2, $3, 1, $4, $5, 0)`,
        [randomUUID(), fixture.manifestId, fixture.listingId, fixture.ownerId, assetId],
      );
      const [{ pid: cleanerPid }]: Array<{ pid: number }> = await cleaner.query('SELECT pg_backend_pid() AS pid');
      const cleanup = cleaner.query(
        `UPDATE listing.media_assets
         SET state = 'DELETING', deletion_started_at = clock_timestamp(), updated_at = clock_timestamp()
         WHERE id = $1`, [assetId],
      );
      await waitUntilBlocked(cleanerPid);
      await writer.commitTransaction();
      await expectSqlState(cleanup, '23514');
      await cleaner.rollbackTransaction();
      expect(await dataSource.query(
        'SELECT state FROM listing.media_assets WHERE id = $1', [assetId],
      )).toEqual([{ state: 'READY' }]);
      expect(await dataSource.query(
        'SELECT count(*)::int AS count FROM listing.media_manifest_items WHERE asset_id = $1', [assetId],
      )).toEqual([{ count: 1 }]);
    } finally {
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      if (cleaner.isTransactionActive) await cleaner.rollbackTransaction();
      await writer.release();
      await cleaner.release();
    }
  }, 15000);

  it('fences a writer behind a committed deletion tombstone', async () => {
    const fixture = await createListingFixture();
    const assetId = await createReadyAsset(fixture);
    const cleaner = dataSource.createQueryRunner();
    const writer = dataSource.createQueryRunner();
    await cleaner.connect();
    await writer.connect();
    await cleaner.startTransaction();
    await writer.startTransaction();
    try {
      await cleaner.query(
        `UPDATE listing.media_assets
         SET state = 'DELETING', deletion_started_at = clock_timestamp(), updated_at = clock_timestamp()
         WHERE id = $1`, [assetId],
      );
      const [{ pid: writerPid }]: Array<{ pid: number }> = await writer.query('SELECT pg_backend_pid() AS pid');
      const insertion = writer.query(
        `INSERT INTO listing.media_manifest_items
          (id, manifest_id, listing_id, listing_version, owner_user_id, asset_id, position)
         VALUES ($1, $2, $3, 1, $4, $5, 0)`,
        [randomUUID(), fixture.manifestId, fixture.listingId, fixture.ownerId, assetId],
      );
      await waitUntilBlocked(writerPid);
      await cleaner.commitTransaction();
      await expectSqlState(insertion, '23514');
      await writer.rollbackTransaction();
      expect(await dataSource.query(
        'SELECT state FROM listing.media_assets WHERE id = $1', [assetId],
      )).toEqual([{ state: 'DELETING' }]);
      expect(await dataSource.query(
        'SELECT count(*)::int AS count FROM listing.media_manifest_items WHERE asset_id = $1', [assetId],
      )).toEqual([{ count: 0 }]);
    } finally {
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      if (cleaner.isTransactionActive) await cleaner.rollbackTransaction();
      await writer.release();
      await cleaner.release();
    }
  }, 15000);
});
