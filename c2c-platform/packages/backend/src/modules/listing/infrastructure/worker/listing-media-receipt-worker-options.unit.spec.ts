import { readListingMediaProcessingWorkerOptions } from './listing-media-processing.module';
import { ListingMediaUploadReceiptModule } from './listing-media-upload-receipt.module';

describe('listing media receipt worker configuration', () => {
  it('enables receipt consumption only with a configured HTTPS queue and media buckets', () => {
    const options = readListingMediaProcessingWorkerOptions({
      MEDIA_PROCESSING_ENABLED: 'true',
      AWS_REGION: 'ap-southeast-1',
      MEDIA_QUARANTINE_BUCKET: 'auction-quarantine-test',
      MEDIA_PROCESSED_BUCKET: 'auction-processed-test',
      MEDIA_RECEIPT_QUEUE_URL: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/auction-media-receipts',
    });

    expect(options).toEqual({
      enabled: true,
      region: 'ap-southeast-1',
      quarantineBucket: 'auction-quarantine-test',
      processedBucket: 'auction-processed-test',
      pollIntervalMs: 5_000,
      receiptQueueUrl: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/auction-media-receipts',
    });
  });

  it('rejects a non-HTTPS receipt queue URL before the worker can start', () => {
    expect(() => readListingMediaProcessingWorkerOptions({
      MEDIA_PROCESSING_ENABLED: 'true',
      AWS_REGION: 'ap-southeast-1',
      MEDIA_QUARANTINE_BUCKET: 'auction-quarantine-test',
      MEDIA_PROCESSED_BUCKET: 'auction-processed-test',
      MEDIA_RECEIPT_QUEUE_URL: 'http://127.0.0.1:9324/queue',
    })).toThrow('MEDIA_RECEIPT_QUEUE_URL must be an HTTPS URL without credentials, query, or fragment.');
  });

  it('rejects receipt queue configuration while media processing is disabled', () => {
    expect(() => readListingMediaProcessingWorkerOptions({
      MEDIA_PROCESSING_ENABLED: 'false',
      MEDIA_RECEIPT_QUEUE_URL: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/queue',
    })).toThrow('MEDIA_RECEIPT_QUEUE_URL requires MEDIA_PROCESSING_ENABLED=true.');
  });

  it('rejects invalid queue URLs at the production module composition boundary', () => {
    expect(() => ListingMediaUploadReceiptModule.register({
      enabled: true,
      region: 'ap-southeast-1',
      quarantineBucket: 'auction-quarantine-test',
      receiptQueueUrl: 'https://user:password@sqs.ap-southeast-1.amazonaws.com/123456789012/queue',
    })).toThrow('MEDIA_RECEIPT_QUEUE_URL must be an HTTPS URL without credentials, query, or fragment.');
  });
});
