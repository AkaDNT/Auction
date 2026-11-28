import { DynamicModule, Module } from '@nestjs/common';
import { S3Client } from '@aws-sdk/client-s3';
import { SQSClient } from '@aws-sdk/client-sqs';
import { DataSource } from 'typeorm';

import { DatabaseModule, DatabaseReadinessService } from '../../../../infrastructure/database/database.module';
import { AdmitUploadReceipt } from '../../application/admit-upload-receipt';
import { PostgresUploadReceiptRecorder } from '../database/postgres-upload-receipt-recorder';
import { S3UploadObjectVerifier } from '../storage/s3-upload-object-verifier';
import { ListingMediaUploadReceiptRuntime } from './listing-media-upload-receipt.runtime';
import { parseListingMediaReceiptQueueUrl } from './parse-listing-media-receipt-queue-url';
import { createListingMediaS3ClientOptions, createListingMediaSqsClientOptions } from './listing-media-aws-client-options';

const RECEIPT_OPTIONS = Symbol('LISTING_MEDIA_UPLOAD_RECEIPT_OPTIONS');

export type ListingMediaUploadReceiptWorkerOptions = {
  enabled: boolean;
  region?: string;
  quarantineBucket?: string;
  receiptQueueUrl?: string;
};

@Module({})
export class ListingMediaUploadReceiptModule {
  static register(options: ListingMediaUploadReceiptWorkerOptions): DynamicModule {
    if (!options.enabled || !options.receiptQueueUrl?.trim()) {
      return { module: ListingMediaUploadReceiptModule };
    }
    if (!options.region?.trim() || !options.quarantineBucket?.trim()) {
      throw new Error('Enabled upload receipt processing requires AWS region and quarantine bucket.');
    }
    const normalized = {
      enabled: true,
      region: options.region.trim(),
      quarantineBucket: options.quarantineBucket.trim(),
      receiptQueueUrl: parseListingMediaReceiptQueueUrl(options.receiptQueueUrl.trim()),
    };

    return {
      module: ListingMediaUploadReceiptModule,
      imports: [DatabaseModule],
      providers: [
        { provide: RECEIPT_OPTIONS, useValue: normalized },
        { provide: S3Client, useFactory: () => new S3Client(createListingMediaS3ClientOptions(normalized.region)) },
        { provide: SQSClient, useFactory: () => new SQSClient(createListingMediaSqsClientOptions(normalized.region)) },
        {
          provide: PostgresUploadReceiptRecorder,
          inject: [DataSource],
          useFactory: (dataSource: DataSource) => new PostgresUploadReceiptRecorder(dataSource),
        },
        {
          provide: S3UploadObjectVerifier,
          inject: [S3Client],
          useFactory: (client: S3Client) => new S3UploadObjectVerifier(client),
        },
        {
          provide: AdmitUploadReceipt,
          inject: [PostgresUploadReceiptRecorder, S3UploadObjectVerifier],
          useFactory: (recorder: PostgresUploadReceiptRecorder, verifier: S3UploadObjectVerifier) =>
            new AdmitUploadReceipt(recorder, verifier, recorder),
        },
        {
          provide: ListingMediaUploadReceiptRuntime,
          inject: [AdmitUploadReceipt, RECEIPT_OPTIONS, DatabaseReadinessService, SQSClient, S3Client],
          useFactory: (admission: AdmitUploadReceipt, receiptOptions: ListingMediaUploadReceiptWorkerOptions,
            readiness: DatabaseReadinessService, queueClient: SQSClient, storageClient: S3Client) =>
            new ListingMediaUploadReceiptRuntime(admission, receiptOptions, readiness, queueClient, storageClient),
        },
      ],
      exports: [ListingMediaUploadReceiptRuntime],
    };
  }
}
