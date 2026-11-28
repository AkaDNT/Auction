import { DynamicModule, Module } from '@nestjs/common';
import { S3Client } from '@aws-sdk/client-s3';
import { DataSource } from 'typeorm';

import { DatabaseModule, DatabaseReadinessService } from '../../../../infrastructure/database/database.module';
import { CleanupListingMediaAssets } from '../../application/cleanup-listing-media-assets';
import { CleanupCancelledListingUploads } from '../../application/cleanup-cancelled-listing-uploads';
import { ExpireStaleUploadIntents } from '../../application/expire-stale-upload-intents';
import { ProcessListingMediaJob } from '../../application/process-listing-media-job';
import { PostgresListingMediaCleanupStore } from '../database/postgres-listing-media-cleanup-store';
import { PostgresCancelledUploadCleanupStore } from '../database/postgres-cancelled-upload-cleanup-store';
import { PostgresStaleUploadIntentExpiryStore } from '../database/postgres-stale-upload-intent-expiry-store';
import { PostgresMediaProcessingJobClaimStore } from '../database/postgres-media-processing-job-claim-store';
import { PostgresMediaProcessingJobFinalizer } from '../database/postgres-media-processing-job-finalizer';
import { IsolatedSharpImageDecoder } from '../media-processing/sharp-image-decoder';
import { S3VersionedMediaObjectDeleter } from '../storage/s3-versioned-media-object-deleter';
import { S3QuarantinedUploadOrphanCleaner } from '../storage/s3-quarantined-upload-orphan-cleaner';
import { S3VersionedMediaSourceDownloader } from '../storage/s3-versioned-media-source-downloader';
import { S3ListingMediaVariantWriter } from '../storage/s3-listing-media-variant-writer';
import { S3UploadObjectVerifier } from '../storage/s3-upload-object-verifier';
import { ListingMediaCleanupRuntime } from './listing-media-cleanup.runtime';
import { ExpireStaleUploadIntentsRuntime } from './expire-stale-upload-intents.runtime';
import { MediaProcessingWorkerRuntime } from './media-processing-worker.runtime';
import { parseListingMediaReceiptQueueUrl } from './parse-listing-media-receipt-queue-url';
import { createListingMediaS3ClientOptions } from './listing-media-aws-client-options';

const WORKER_OPTIONS = Symbol('LISTING_MEDIA_PROCESSING_WORKER_OPTIONS');
const SOURCE_DOWNLOADER = Symbol('LISTING_MEDIA_SOURCE_DOWNLOADER');
const IMAGE_PROCESSOR = Symbol('LISTING_MEDIA_IMAGE_PROCESSOR');
const VARIANT_WRITER = Symbol('LISTING_MEDIA_VARIANT_WRITER');

export type ListingMediaProcessingWorkerOptions = {
  enabled: boolean;
  region?: string;
  quarantineBucket?: string;
  processedBucket?: string;
  receiptQueueUrl?: string;
  pollIntervalMs?: number;
};

export function readListingMediaProcessingWorkerOptions(
  env: NodeJS.ProcessEnv = process.env,
): ListingMediaProcessingWorkerOptions {
  const enabledValue = env.MEDIA_PROCESSING_ENABLED ?? 'false';
  if (enabledValue !== 'true' && enabledValue !== 'false') {
    throw new Error('MEDIA_PROCESSING_ENABLED must be true or false.');
  }
  const receiptQueueUrlValue = env.MEDIA_RECEIPT_QUEUE_URL?.trim();
  if (enabledValue === 'false') {
    if (receiptQueueUrlValue) throw new Error('MEDIA_RECEIPT_QUEUE_URL requires MEDIA_PROCESSING_ENABLED=true.');
    return { enabled: false };
  }

  const region = env.AWS_REGION?.trim() || env.AWS_DEFAULT_REGION?.trim();
  const quarantineBucket = env.MEDIA_QUARANTINE_BUCKET?.trim();
  const processedBucket = env.MEDIA_PROCESSED_BUCKET?.trim();
  const pollIntervalMs = env.MEDIA_PROCESSING_POLL_INTERVAL_MS === undefined
    ? 5_000
    : Number(env.MEDIA_PROCESSING_POLL_INTERVAL_MS);
  if (!region || !quarantineBucket || !processedBucket) {
    throw new Error('Enabled media processing requires AWS region and both media buckets.');
  }
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 100 || pollIntervalMs > 60_000) {
    throw new Error('MEDIA_PROCESSING_POLL_INTERVAL_MS must be an integer from 100 to 60000.');
  }
  return {
    enabled: true, region, quarantineBucket, processedBucket, pollIntervalMs,
    ...(receiptQueueUrlValue ? { receiptQueueUrl: parseListingMediaReceiptQueueUrl(receiptQueueUrlValue) } : {}),
  };
}

@Module({})
export class ListingMediaProcessingModule {
  static register(options: ListingMediaProcessingWorkerOptions): DynamicModule {
    if (!options.enabled) return { module: ListingMediaProcessingModule };
    if (!options.region?.trim() || !options.quarantineBucket?.trim() || !options.processedBucket?.trim()) {
      throw new Error('Enabled media processing requires AWS region and both media buckets.');
    }
    const pollIntervalMs = options.pollIntervalMs ?? 5_000;
    if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 100 || pollIntervalMs > 60_000) {
      throw new Error('Media processing poll interval must be an integer from 100 to 60000.');
    }

    const normalized = { ...options, pollIntervalMs };
    return {
      module: ListingMediaProcessingModule,
      imports: [DatabaseModule],
      providers: [
        { provide: WORKER_OPTIONS, useValue: normalized },
        { provide: S3Client, useFactory: () => new S3Client(createListingMediaS3ClientOptions(normalized.region!)) },
        {
          provide: PostgresMediaProcessingJobClaimStore,
          inject: [DataSource],
          useFactory: (dataSource: DataSource) => new PostgresMediaProcessingJobClaimStore(dataSource),
        },
        {
          provide: PostgresMediaProcessingJobFinalizer,
          inject: [DataSource],
          useFactory: (dataSource: DataSource) => new PostgresMediaProcessingJobFinalizer(dataSource),
        },
        {
          provide: PostgresListingMediaCleanupStore,
          inject: [DataSource],
          useFactory: (dataSource: DataSource) => new PostgresListingMediaCleanupStore(dataSource),
        },
        {
          provide: PostgresCancelledUploadCleanupStore,
          inject: [DataSource, WORKER_OPTIONS],
          useFactory: (dataSource: DataSource, workerOptions: ListingMediaProcessingWorkerOptions) =>
            new PostgresCancelledUploadCleanupStore(dataSource, workerOptions.quarantineBucket!),
        },
        {
          provide: PostgresStaleUploadIntentExpiryStore,
          inject: [DataSource],
          useFactory: (dataSource: DataSource) => new PostgresStaleUploadIntentExpiryStore(dataSource),
        },
        {
          provide: S3UploadObjectVerifier,
          inject: [S3Client],
          useFactory: (client: S3Client) => new S3UploadObjectVerifier(client),
        },
        {
          provide: ExpireStaleUploadIntents,
          inject: [PostgresStaleUploadIntentExpiryStore, S3UploadObjectVerifier],
          useFactory: (store: PostgresStaleUploadIntentExpiryStore, verifier: S3UploadObjectVerifier) =>
            new ExpireStaleUploadIntents(store, verifier),
        },
        {
          provide: S3VersionedMediaObjectDeleter,
          inject: [S3Client],
          useFactory: (client: S3Client) => new S3VersionedMediaObjectDeleter(client),
        },
        {
          provide: CleanupListingMediaAssets,
          inject: [PostgresListingMediaCleanupStore, S3VersionedMediaObjectDeleter],
          useFactory: (store: PostgresListingMediaCleanupStore, deleter: S3VersionedMediaObjectDeleter) =>
            new CleanupListingMediaAssets(store, deleter),
        },
        {
          provide: S3QuarantinedUploadOrphanCleaner,
          inject: [S3Client, WORKER_OPTIONS],
          useFactory: (client: S3Client, workerOptions: ListingMediaProcessingWorkerOptions) =>
            new S3QuarantinedUploadOrphanCleaner(client, workerOptions.quarantineBucket!),
        },
        {
          provide: CleanupCancelledListingUploads,
          inject: [PostgresCancelledUploadCleanupStore, S3QuarantinedUploadOrphanCleaner],
          useFactory: (store: PostgresCancelledUploadCleanupStore, cleaner: S3QuarantinedUploadOrphanCleaner) =>
            new CleanupCancelledListingUploads(store, cleaner),
        },
        {
          provide: SOURCE_DOWNLOADER,
          inject: [S3Client],
          useFactory: (client: S3Client) =>
            new S3VersionedMediaSourceDownloader(client, normalized.quarantineBucket),
        },
        { provide: IMAGE_PROCESSOR, useFactory: () => new IsolatedSharpImageDecoder() },
        {
          provide: VARIANT_WRITER,
          inject: [S3Client],
          useFactory: (client: S3Client) => new S3ListingMediaVariantWriter(client, normalized.processedBucket!),
        },
        {
          provide: ProcessListingMediaJob,
          inject: [PostgresMediaProcessingJobClaimStore, SOURCE_DOWNLOADER, IMAGE_PROCESSOR,
            VARIANT_WRITER, PostgresMediaProcessingJobFinalizer],
          useFactory: (jobs: PostgresMediaProcessingJobClaimStore,
            downloader: S3VersionedMediaSourceDownloader, decoder: IsolatedSharpImageDecoder,
            writer: S3ListingMediaVariantWriter, finalizer: PostgresMediaProcessingJobFinalizer) =>
            new ProcessListingMediaJob(jobs, downloader, decoder, writer, finalizer),
        },
        {
          provide: MediaProcessingWorkerRuntime,
          inject: [ProcessListingMediaJob, WORKER_OPTIONS, DatabaseReadinessService, S3Client],
          useFactory: (processor: ProcessListingMediaJob, workerOptions: ListingMediaProcessingWorkerOptions,
            readiness: DatabaseReadinessService, client: S3Client) =>
            new MediaProcessingWorkerRuntime(processor, workerOptions.pollIntervalMs!, readiness, client),
        },
        {
          provide: ListingMediaCleanupRuntime,
          inject: [CleanupListingMediaAssets, CleanupCancelledListingUploads, WORKER_OPTIONS, DatabaseReadinessService],
          useFactory: (cleanup: CleanupListingMediaAssets,
            cancelledUploadCleanup: CleanupCancelledListingUploads,
            workerOptions: ListingMediaProcessingWorkerOptions, readiness: DatabaseReadinessService) =>
            new ListingMediaCleanupRuntime(cleanup, cancelledUploadCleanup, workerOptions.pollIntervalMs!, readiness),
        },
        {
          provide: ExpireStaleUploadIntentsRuntime,
          inject: [ExpireStaleUploadIntents, WORKER_OPTIONS, DatabaseReadinessService],
          useFactory: (expireIntents: ExpireStaleUploadIntents,
            workerOptions: ListingMediaProcessingWorkerOptions, readiness: DatabaseReadinessService) =>
            new ExpireStaleUploadIntentsRuntime(expireIntents, workerOptions.pollIntervalMs!, readiness),
        },
      ],
      exports: [ProcessListingMediaJob, MediaProcessingWorkerRuntime, CleanupListingMediaAssets,
        CleanupCancelledListingUploads, ListingMediaCleanupRuntime, ExpireStaleUploadIntents, ExpireStaleUploadIntentsRuntime],
    };
  }
}
