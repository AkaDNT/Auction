import type { FactoryProvider } from '@nestjs/common';
import { S3Client } from '@aws-sdk/client-s3';
import { SQSClient } from '@aws-sdk/client-sqs';

import { ListingMediaProcessingModule } from './listing-media-processing.module';
import { ListingMediaUploadReceiptModule } from './listing-media-upload-receipt.module';

jest.mock('@aws-sdk/client-s3', () => {
  const actual = jest.requireActual<typeof import('@aws-sdk/client-s3')>('@aws-sdk/client-s3');
  return { ...actual, S3Client: jest.fn().mockImplementation(() => ({ destroy: jest.fn() })) };
});

jest.mock('@aws-sdk/client-sqs', () => {
  const actual = jest.requireActual<typeof import('@aws-sdk/client-sqs')>('@aws-sdk/client-sqs');
  return { ...actual, SQSClient: jest.fn().mockImplementation(() => ({ destroy: jest.fn() })) };
});

function clientFactory(module: { providers?: Array<FactoryProvider | unknown> }, token: unknown): () => unknown {
  const provider = module.providers?.find(candidate =>
    typeof candidate === 'object' && candidate !== null && 'provide' in candidate &&
      (candidate as FactoryProvider).provide === token) as FactoryProvider | undefined;
  if (typeof provider?.useFactory !== 'function') throw new Error('Expected a registered client factory.');
  return provider.useFactory as () => unknown;
}

describe('listing media AWS client runtime registration', () => {
  beforeEach(() => {
    jest.mocked(S3Client).mockClear();
    jest.mocked(SQSClient).mockClear();
  });

  it('registers S3 clients with bounded connect, request and socket timeouts', () => {
    const module = ListingMediaProcessingModule.register({
      enabled: true,
      region: 'ap-southeast-1',
      quarantineBucket: 'quarantine-fixture',
      processedBucket: 'processed-fixture',
    });

    clientFactory(module, S3Client)();

    expect(jest.mocked(S3Client)).toHaveBeenCalledWith(expect.objectContaining({
      region: 'ap-southeast-1',
      maxAttempts: 2,
      requestHandler: expect.objectContaining({
        connectionTimeout: 3_000,
        requestTimeout: 15_000,
        socketTimeout: 10_000,
        throwOnRequestTimeout: true,
      }),
    }));
  });

  it('registers SQS with a request timeout longer than the 20-second long poll', () => {
    const module = ListingMediaUploadReceiptModule.register({
      enabled: true,
      region: 'ap-southeast-1',
      quarantineBucket: 'quarantine-fixture',
      receiptQueueUrl: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/receipt-fixture',
    });

    clientFactory(module, SQSClient)();

    expect(jest.mocked(SQSClient)).toHaveBeenCalledWith(expect.objectContaining({
      region: 'ap-southeast-1',
      maxAttempts: 2,
      requestHandler: expect.objectContaining({
        connectionTimeout: 3_000,
        requestTimeout: 30_000,
        socketTimeout: 25_000,
        throwOnRequestTimeout: true,
      }),
    }));
  });
});
