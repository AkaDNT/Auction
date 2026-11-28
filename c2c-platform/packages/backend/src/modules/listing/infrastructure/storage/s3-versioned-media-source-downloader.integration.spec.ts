import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

import {
  MediaSourceIntegrityError,
  MediaSourceUnavailableError,
  S3VersionedMediaSourceDownloader,
} from './s3-versioned-media-source-downloader';

describe('S3VersionedMediaSourceDownloader', () => {
  const source = Buffer.from('synthetic image source bytes');
  const sourceSha256 = createHash('sha256').update(source).digest('hex');
  const identity = {
    bucket: 'private-quarantine',
    key: 'quarantine/intent/source',
    versionId: 'immutable-version-1',
    expectedBytes: source.length,
    expectedSha256: sourceSha256,
  };

  function createDownloader(response: Record<string, unknown>) {
    const send = jest.fn().mockResolvedValue(response);
    const client = { send } as unknown as S3Client;
    return { downloader: new S3VersionedMediaSourceDownloader(client), send };
  }

  it('requests the exact immutable version and verifies streamed size and SHA-256', async () => {
    const { downloader, send } = createDownloader({
      VersionId: identity.versionId,
      ContentLength: source.length,
      Body: Readable.from([source.subarray(0, 9), source.subarray(9)]),
    });

    await expect(downloader.download(identity)).resolves.toEqual(source);

    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0][0] as GetObjectCommand;
    expect(command).toBeInstanceOf(GetObjectCommand);
    expect(command.input).toEqual({
      Bucket: identity.bucket,
      Key: identity.key,
      VersionId: identity.versionId,
      ChecksumMode: 'ENABLED',
    });
  });

  it('fails closed when an admitted source does not belong to the configured quarantine bucket', async () => {
    const send = jest.fn();
    const client = { send } as unknown as S3Client;
    const downloader = new S3VersionedMediaSourceDownloader(client, 'approved-quarantine');

    await expect(downloader.download(identity)).rejects.toBeInstanceOf(MediaSourceIntegrityError);
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects a response for a different version', async () => {
    const { downloader } = createDownloader({
      VersionId: 'different-version', ContentLength: source.length, Body: Readable.from([source]),
    });
    await expect(downloader.download(identity)).rejects.toBeInstanceOf(MediaSourceIntegrityError);
  });

  it('rejects a declared length mismatch before consuming the body', async () => {
    const body = Readable.from([source]);
    const { downloader } = createDownloader({
      VersionId: identity.versionId, ContentLength: source.length + 1, Body: body,
    });
    await expect(downloader.download(identity)).rejects.toBeInstanceOf(MediaSourceIntegrityError);
    expect(body.destroyed).toBe(true);
  });

  it('enforces the byte limit while reading even when ContentLength lies', async () => {
    const body = Readable.from([Buffer.alloc(8 * 1024 * 1024), Buffer.from([1])]);
    const { downloader } = createDownloader({
      VersionId: identity.versionId, ContentLength: 1, Body: body,
    });
    await expect(downloader.download({ ...identity, expectedBytes: 1 }))
      .rejects.toBeInstanceOf(MediaSourceIntegrityError);
    expect(body.destroyed).toBe(true);
  });

  it('rejects a downloaded SHA-256 mismatch', async () => {
    const { downloader } = createDownloader({
      VersionId: identity.versionId, ContentLength: source.length, Body: Readable.from([source]),
    });
    await expect(downloader.download({ ...identity, expectedSha256: '0'.repeat(64) }))
      .rejects.toBeInstanceOf(MediaSourceIntegrityError);
  });

  it('treats S3 errors, missing bodies, and stream failures as retryable storage failures', async () => {
    const failedSend = jest.fn().mockRejectedValue(new Error('synthetic S3 outage'));
    const failedDownloader = new S3VersionedMediaSourceDownloader({ send: failedSend } as unknown as S3Client);
    await expect(failedDownloader.download(identity)).rejects.toBeInstanceOf(MediaSourceUnavailableError);

    const { downloader: missingBody } = createDownloader({
      VersionId: identity.versionId, ContentLength: source.length,
    });
    await expect(missingBody.download(identity)).rejects.toBeInstanceOf(MediaSourceUnavailableError);

    const brokenStream = new Readable({
      read() { this.destroy(new Error('synthetic stream failure')); },
    });
    const { downloader: streamFailure } = createDownloader({
      VersionId: identity.versionId, ContentLength: source.length, Body: brokenStream,
    });
    await expect(streamFailure.download(identity)).rejects.toBeInstanceOf(MediaSourceUnavailableError);
  });
});
