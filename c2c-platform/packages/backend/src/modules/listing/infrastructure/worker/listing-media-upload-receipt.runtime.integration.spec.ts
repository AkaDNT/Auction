import { randomUUID } from 'node:crypto';

import { DeleteMessageCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Test } from '@nestjs/testing';
import { DataSource, type DataSourceOptions } from 'typeorm';

import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { AdmitUploadReceipt } from '../../application/admit-upload-receipt';
import { ListingMediaUploadReceiptModule } from './listing-media-upload-receipt.module';
import { ListingMediaUploadReceiptRuntime } from './listing-media-upload-receipt.runtime';

describe('listing upload receipt worker production module contract', () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let dataSource: DataSource;
  let dispose: () => Promise<void>;

  beforeAll(async () => {
    ({ dataSource, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(dataSource);
    process.env.DATABASE_URL = String((dataSource.options as Extract<DataSourceOptions, { type: 'postgres' }>).url);
  });

  afterAll(async () => {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (dispose) await dispose();
  });

  it('keeps pending receipts and retries an ambiguous acknowledgement without duplicating admission', async () => {
    const listing = await createListingWithReservedUpload();
    const checksum = 'b'.repeat(64);
    const versionId = `s3-version-${randomUUID()}`;
    const eventTime = new Date().toISOString();
    const body = JSON.stringify({ Records: [{
      eventSource: 'aws:s3',
      eventName: 'ObjectCreated:Put',
      eventTime,
      s3: {
        bucket: { name: 'quarantine-fixture' },
        object: { key: encodeURIComponent(listing.key), versionId },
      },
    }] });
    let deliveryCount = 0;
    let deleteCount = 0;
    const deleteSnapshots: unknown[] = [];
    const intentStatesAtVerification: string[] = [];
    let resolveDeleted!: () => void;
    const deleted = new Promise<void>(resolve => { resolveDeleted = resolve; });
    const sqsSend = jest.fn(async (command: unknown, sendOptions?: { abortSignal?: AbortSignal }) => {
      if (command instanceof ReceiveMessageCommand) {
        if (deliveryCount < 3) {
          deliveryCount += 1;
          return { Messages: [{ Body: body, ReceiptHandle: `synthetic-receipt-handle-${deliveryCount}` }] };
        }
        return new Promise((resolve, reject) => {
          const signal = sendOptions?.abortSignal;
          if (!signal) return reject(new Error('ReceiveMessage must be abortable during shutdown.'));
          signal.addEventListener('abort', () => {
            const error = new Error('Aborted');
            error.name = 'AbortError';
            reject(error);
          }, { once: true });
        });
      }
      if (command instanceof DeleteMessageCommand) {
        deleteCount += 1;
        deleteSnapshots.push({
          intent: await dataSource.query('SELECT state,source_version_id FROM listing.media_upload_intents WHERE id=$1',
            [listing.intentId]),
          assets: await dataSource.query('SELECT state FROM listing.media_assets WHERE upload_intent_id=$1',
            [listing.intentId]),
          jobs: await dataSource.query('SELECT state FROM listing.media_processing_jobs WHERE intent_id=$1',
            [listing.intentId]),
          receiptHandle: command.input.ReceiptHandle,
        });
        if (deleteCount === 1) throw new Error('Synthetic delete acknowledgement timeout.');
        resolveDeleted();
        return {};
      }
      throw new Error(`Unexpected SQS SDK command: ${String((command as { constructor?: { name?: string } })?.constructor?.name)}`);
    });
    const s3Send = jest.fn(async (command: unknown) => {
      if (!(command instanceof HeadObjectCommand)) throw new Error('Expected the production verifier to issue HeadObject.');
      expect(command.input).toMatchObject({
        Bucket: 'quarantine-fixture', Key: listing.key, VersionId: versionId, ChecksumMode: 'ENABLED',
      });
      const [{ state }] = await dataSource.query('SELECT state FROM listing.media_upload_intents WHERE id=$1',
        [listing.intentId]) as Array<{ state: string }>;
      intentStatesAtVerification.push(state);
      if (s3Send.mock.calls.length === 1) {
        throw Object.assign(new Error('Object version is not visible yet.'), {
          name: 'NotFound', $metadata: { httpStatusCode: 404 },
        });
      }
      return {
        VersionId: versionId,
        ContentLength: 128,
        ChecksumSHA256: Buffer.from(checksum, 'hex').toString('base64'),
        ChecksumType: 'FULL_OBJECT',
        DeleteMarker: false,
      };
    });
    const queueClient = { send: sqsSend, destroy: jest.fn() } as unknown as SQSClient;
    const storageClient = { send: s3Send, destroy: jest.fn() } as unknown as S3Client;
    const testingModule = await Test.createTestingModule({
      imports: [ListingMediaUploadReceiptModule.register({
        enabled: true,
        region: 'ap-southeast-1',
        quarantineBucket: 'quarantine-fixture',
        receiptQueueUrl: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/auction-media-receipts',
      })],
    })
      .overrideProvider(SQSClient).useValue(queueClient)
      .overrideProvider(S3Client).useValue(storageClient)
      .compile();
    const runtime = testingModule.get(ListingMediaUploadReceiptRuntime);
    await testingModule.init();

    try {
      expect(testingModule.get(AdmitUploadReceipt)).toBeInstanceOf(AdmitUploadReceipt);
      expect(testingModule.get(SQSClient)).toBe(queueClient);
      expect(runtime.isStarted()).toBe(true);
      await waitFor(deleted);

      const committedSnapshot = {
        intent: [{ state: 'ADMITTED', source_version_id: versionId }],
        assets: [{ state: 'PENDING' }],
        jobs: [{ state: 'PENDING' }],
      };
      expect(deleteSnapshots).toEqual([
        { ...committedSnapshot, receiptHandle: 'synthetic-receipt-handle-2' },
        { ...committedSnapshot, receiptHandle: 'synthetic-receipt-handle-3' },
      ]);
      const firstReceive = sqsSend.mock.calls[0]?.[0] as ReceiveMessageCommand;
      expect(firstReceive).toBeInstanceOf(ReceiveMessageCommand);
      expect(firstReceive.input).toMatchObject({
        QueueUrl: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/auction-media-receipts',
        MaxNumberOfMessages: 1,
        WaitTimeSeconds: 20,
        VisibilityTimeout: 120,
      });
      expect(sqsSend.mock.calls.filter(([command]) => command instanceof ReceiveMessageCommand)).toHaveLength(4);
      expect(sqsSend.mock.calls.filter(([command]) => command instanceof DeleteMessageCommand)).toHaveLength(2);
      expect(s3Send).toHaveBeenCalledTimes(3);
      expect(intentStatesAtVerification).toEqual(['RESERVED', 'RECONCILIATION_PENDING', 'ADMITTED']);
    } finally {
      await testingModule.close();
    }
    expect(runtime.isStopped()).toBe(true);
    expect(queueClient.destroy).toHaveBeenCalledTimes(1);
    expect(storageClient.destroy).toHaveBeenCalledTimes(1);
  });

  it('acknowledges a bucket-matched S3 notification test event without treating it as an upload receipt', async () => {
    let delivered = false;
    let resolveAcknowledged!: () => void;
    const acknowledged = new Promise<void>(resolve => { resolveAcknowledged = resolve; });
    const sqsSend = jest.fn(async (command: unknown, sendOptions?: { abortSignal?: AbortSignal }) => {
        if (command instanceof ReceiveMessageCommand && !delivered) {
          delivered = true;
          return { Messages: [{
            Body: JSON.stringify({
              Service: 'Amazon S3',
              Event: 's3:TestEvent',
              Time: '2026-11-20T03:15:00.000Z',
              Bucket: 'quarantine-fixture',
              RequestId: 's3-test-request',
              HostId: 's3-test-host',
            }),
            ReceiptHandle: 'synthetic-s3-test-event-handle',
          }] };
        }
        if (command instanceof ReceiveMessageCommand) {
          return new Promise((resolve, reject) => {
            const signal = sendOptions?.abortSignal;
            if (!signal) return reject(new Error('ReceiveMessage must be abortable during shutdown.'));
            signal.addEventListener('abort', () => {
              const error = new Error('Aborted');
              error.name = 'AbortError';
              reject(error);
            }, { once: true });
          });
        }
        if (command instanceof DeleteMessageCommand) {
          resolveAcknowledged();
          return {};
        }
        throw new Error(`Unexpected SQS SDK command: ${String((command as { constructor?: { name?: string } })?.constructor?.name)}`);
      });
    const queueClient = {
      send: sqsSend,
      destroy: jest.fn(),
    } as unknown as SQSClient;
    const storageClient = { send: jest.fn(), destroy: jest.fn() } as unknown as S3Client;
    const testingModule = await Test.createTestingModule({
      imports: [ListingMediaUploadReceiptModule.register({
        enabled: true,
        region: 'ap-southeast-1',
        quarantineBucket: 'quarantine-fixture',
        receiptQueueUrl: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/auction-media-receipts',
      })],
    })
      .overrideProvider(SQSClient).useValue(queueClient)
      .overrideProvider(S3Client).useValue(storageClient)
      .compile();
    const runtime = testingModule.get(ListingMediaUploadReceiptRuntime);

    try {
      await testingModule.init();
      await waitFor(acknowledged);
      const deleteCommands = sqsSend.mock.calls
        .map(([command]) => command)
        .filter((command): command is DeleteMessageCommand => command instanceof DeleteMessageCommand);
      expect(deleteCommands).toHaveLength(1);
      expect(deleteCommands[0]?.input).toMatchObject({
        QueueUrl: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/auction-media-receipts',
        ReceiptHandle: 'synthetic-s3-test-event-handle',
      });
      expect(storageClient.send).not.toHaveBeenCalled();
      expect(runtime.isStarted()).toBe(true);
    } finally {
      await testingModule.close();
    }
    expect(runtime.isStopped()).toBe(true);
  }, 10_000);

  async function createListingWithReservedUpload(): Promise<{
    listingId: string; ownerId: string; key: string; versionId: string; intentId: string;
  }> {
    const ownerId = randomUUID();
    const sellerId = randomUUID();
    const listingId = randomUUID();
    const manifestId = randomUUID();
    const intentId = randomUUID();
    const key = `uploads/${intentId}`;
    const versionId = `version-${intentId}`;
    await dataSource.query('INSERT INTO identity.users (id) VALUES ($1)', [ownerId]);
    const queryRunner = dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      await queryRunner.query(`INSERT INTO seller.seller_profiles (id,user_id,current_profile_version)
        VALUES ($1,$2,1)`, [sellerId, ownerId]);
      await queryRunner.query(`INSERT INTO seller.seller_profile_versions
        (seller_id,version,fake_display_name,fake_description)
        VALUES ($1,1,'Fixture seller','Fixture seller description')`, [sellerId]);
      await queryRunner.commitTransaction();
      await queryRunner.startTransaction();
      await queryRunner.query(`INSERT INTO listing.listings
        (id,seller_id,seller_user_id,current_version,status) VALUES ($1,$2,$3,1,'DRAFT')`,
      [listingId, sellerId, ownerId]);
      await queryRunner.query(`INSERT INTO listing.listing_versions
        (listing_id,version,title,description,category_code,condition_code)
        VALUES ($1,1,'Fixture listing','Fixture description','electronics','used-good')`, [listingId]);
      await queryRunner.commitTransaction();
      await queryRunner.query(`INSERT INTO listing.media_manifests (id,listing_id,listing_version,owner_user_id)
        VALUES ($1,$2,1,$3)`, [manifestId, listingId, ownerId]);
      await queryRunner.query(`INSERT INTO listing.media_upload_intents
        (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
         quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,expires_at)
        VALUES ($1,$2,$3,1,$4,1,'quarantine-fixture',$5,128,'image/png',$6,'RESERVED',clock_timestamp()+interval '10 minutes')`,
      [intentId, ownerId, listingId, manifestId, key, 'b'.repeat(64)]);
    } finally {
      await queryRunner.release();
    }
    return { listingId, ownerId, key, versionId, intentId };
  }

  async function waitFor(promise: Promise<void>): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Timed out waiting for durable receipt acknowledgement.')), 5_000);
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
});
