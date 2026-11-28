import { createServer, type Server } from 'node:http';

import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';

import { createListingMediaS3ClientOptions } from './listing-media-aws-client-options';

describe('listing media AWS SDK request bounds', () => {
  let server: Server;
  let endpoint: string;

  beforeAll(async () => {
    server = createServer(() => {
      // Intentionally leave the local request unanswered to exercise the SDK HTTP timeout.
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback TCP server.');
    endpoint = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  it('aborts an unanswered S3 SDK request within its configured request timeout', async () => {
    const options = createListingMediaS3ClientOptions('ap-southeast-1');
    const client = new S3Client({
      ...options,
      endpoint,
      forcePathStyle: true,
      maxAttempts: 1,
      credentials: { accessKeyId: 'LOCAL_TEST_ONLY', secretAccessKey: 'LOCAL_TEST_ONLY' },
    });
    const startedAt = Date.now();

    try {
      await expect(client.send(new HeadObjectCommand({ Bucket: 'quarantine-fixture', Key: 'stalled' })))
        .rejects.toMatchObject({ name: 'TimeoutError' });
      expect(Date.now() - startedAt).toBeLessThan(20_000);
    } finally {
      client.destroy();
      server.closeAllConnections();
    }
  }, 20_000);
});
