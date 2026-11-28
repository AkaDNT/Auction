import { ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { ListObjectVersionsCommand, S3Client } from '@aws-sdk/client-s3';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource, type DataSourceOptions } from 'typeorm';

import { createDisposableTestDatabase } from '../../../packages/backend/test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../packages/backend/src/infrastructure/database/migration-runner';
import { CleanupCancelledListingUploads, ExpireStaleUploadIntentsRuntime,
  ListingMediaCleanupRuntime, ListingMediaUploadReceiptRuntime } from '@repo/backend';
import { AppModule } from './app.module';

describe('worker receipt composition contract', () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let dispose: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const database = await createDisposableTestDatabase();
    dispose = database.dispose;
    await runMigrationsWithAdvisoryLock(database.dataSource);
    process.env.DATABASE_URL = String((database.dataSource.options as Extract<DataSourceOptions,
      { type: 'postgres' }>).url);
    await database.dataSource.destroy();
  });

  afterAll(async () => {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (dispose) await dispose();
  });

  it('starts the receipt runtime through the worker AppModule and aborts its long poll on shutdown', async () => {
    const runtimeErrors: string[] = [];
    const loggerSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(message => {
      runtimeErrors.push(typeof message === 'string' ? message : JSON.stringify(message));
    });
    let receiveCommand: ReceiveMessageCommand | undefined;
    let signalAtReceive: AbortSignal | undefined;
    const s3Send = jest.fn((command: unknown) => {
      if (!(command instanceof ListObjectVersionsCommand)) throw new Error('Unexpected S3 command.');
      return Promise.resolve({ IsTruncated: false });
    });
    const s3Client = { send: s3Send, destroy: jest.fn() } as unknown as S3Client;
    const sqsClient = {
      send: jest.fn((command: unknown, options?: { abortSignal?: AbortSignal }) => {
        if (!(command instanceof ReceiveMessageCommand)) throw new Error('Unexpected SQS command.');
        receiveCommand = command;
        signalAtReceive = options?.abortSignal;
        return new Promise((resolve, reject) => {
          if (!signalAtReceive) return reject(new Error('Worker did not pass an abort signal to SQS.'));
          signalAtReceive.addEventListener('abort', () => {
            const error = new Error('Long poll aborted during shutdown.');
            error.name = 'AbortError';
            reject(error);
          }, { once: true });
        });
      }),
      destroy: jest.fn(),
    } as unknown as SQSClient;
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.register({
        enabled: true,
        region: 'ap-southeast-1',
        quarantineBucket: 'quarantine-fixture',
        processedBucket: 'processed-fixture',
        receiptQueueUrl: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/auction-media-receipts',
        pollIntervalMs: 60_000,
      })],
    }).overrideProvider(SQSClient).useValue(sqsClient)
      .overrideProvider(S3Client).useValue(s3Client).compile();

    const runtime = moduleRef.get(ListingMediaUploadReceiptRuntime);
    const expiryRuntime = moduleRef.get(ExpireStaleUploadIntentsRuntime);
    const cleanupRuntime = moduleRef.get(ListingMediaCleanupRuntime);
    const cleanupUseCase = moduleRef.get(CleanupCancelledListingUploads);
    const dataSource = moduleRef.get(DataSource);
    const cancelledIntentId = await seedEligibleCancelledIntent(dataSource);
    await moduleRef.init();
    try {
      expect(runtime.isStarted()).toBe(true);
      expect(expiryRuntime.isStarted()).toBe(true);
      expect(cleanupRuntime.isStarted()).toBe(true);
      expect(cleanupUseCase).toBeInstanceOf(CleanupCancelledListingUploads);
      expect(receiveCommand).toBeInstanceOf(ReceiveMessageCommand);
      expect(receiveCommand?.input).toMatchObject({
        QueueUrl: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/auction-media-receipts',
        WaitTimeSeconds: 20,
        MaxNumberOfMessages: 1,
      });
      expect(signalAtReceive?.aborted).toBe(false);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(runtimeErrors).not.toEqual(expect.arrayContaining([
        expect.stringContaining('listing.media_worker.poll_failed'),
      ]));
      const deadline = Date.now() + 4_000;
      let completed = false;
      while (Date.now() < deadline) {
        const [row] = await dataSource.query(`SELECT orphan_cleanup_completed_at FROM listing.media_upload_intents
          WHERE id=$1`, [cancelledIntentId]) as Array<{ orphan_cleanup_completed_at: Date | null }>;
        if (row?.orphan_cleanup_completed_at) { completed = true; break; }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect(completed).toBe(true);
      expect(s3Send.mock.calls[0]?.[0]).toBeInstanceOf(ListObjectVersionsCommand);
      expect((s3Send.mock.calls[0]?.[0] as ListObjectVersionsCommand).input).toEqual({
        Bucket: 'quarantine-fixture',
        Prefix: expect.stringMatching(/^quarantine\/[0-9a-f-]+\/[0-9a-f-]+\/[0-9a-f-]+$/),
      });
    } finally {
      await moduleRef.close();
      loggerSpy.mockRestore();
    }
    expect(signalAtReceive?.aborted).toBe(true);
    expect(runtime.isStopped()).toBe(true);
    expect(expiryRuntime.isStopped()).toBe(true);
    expect(cleanupRuntime.isStopped()).toBe(true);
    expect(sqsClient.destroy).toHaveBeenCalledTimes(1);
    expect(s3Client.destroy).toHaveBeenCalledTimes(2);
  });
});

async function seedEligibleCancelledIntent(dataSource: DataSource): Promise<string> {
  const { randomUUID } = await import('node:crypto');
  const ownerId = randomUUID();
  const sellerId = randomUUID();
  const listingId = randomUUID();
  const manifestId = randomUUID();
  const intentId = randomUUID();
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
       quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,
       created_at,expires_at,cancelled_at)
      VALUES($1,$2,$3,1,$4,1,'quarantine-fixture',$5,1,'image/png',$6,'CANCELLED',
       clock_timestamp()-interval '26 hours',clock_timestamp()-interval '25 hours 45 minutes',clock_timestamp())`,
    [intentId, ownerId, listingId, manifestId, `quarantine/${ownerId}/${listingId}/${intentId}`, 'a'.repeat(64)]);
  });
  return intentId;
}
