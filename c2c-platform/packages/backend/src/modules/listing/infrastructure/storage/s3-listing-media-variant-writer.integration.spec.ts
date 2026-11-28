import {
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';

import {
  ListingMediaVariantIntegrityError,
  ListingMediaVariantUnavailableError,
  S3ListingMediaVariantWriter,
} from './s3-listing-media-variant-writer';

describe('S3ListingMediaVariantWriter', () => {
  const bytes = Buffer.from('normalized webp bytes');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const input = {
    assetId: 'e9abf9e0-a1e5-4a3d-9be9-e68894088512',
    processorVersion: 'sharp-0.35.5-webp-q80-v1',
    name: 'thumbnail' as const,
    bytes,
    sha256,
    width: 480,
    height: 240,
  };

  function writer(send: jest.Mock) {
    return new S3ListingMediaVariantWriter({ send } as unknown as S3Client, 'private-media');
  }

  it('conditionally writes a deterministic private WebP key with its full-object checksum', async () => {
    const send = jest.fn().mockResolvedValue({ VersionId: 'variant-version-1', ChecksumSHA256: Buffer.from(sha256, 'hex').toString('base64') });

    const result = await writer(send).write(input);

    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0][0] as PutObjectCommand;
    expect(command).toBeInstanceOf(PutObjectCommand);
    expect(command.input).toMatchObject({
      Bucket: 'private-media',
      Key: `processed/${input.assetId}/${input.processorVersion}/thumbnail.webp`,
      Body: bytes,
      ContentLength: bytes.length,
      ContentType: 'image/webp',
      ChecksumSHA256: Buffer.from(sha256, 'hex').toString('base64'),
      IfNoneMatch: '*',
    });
    expect(result).toMatchObject({ bucket: 'private-media', versionId: 'variant-version-1', sha256 });
  });

  it('recovers an identical prior conditional write by verifying the pinned stored version', async () => {
    const send = jest.fn()
      .mockRejectedValueOnce(Object.assign(new Error('precondition'), { name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } }))
      .mockResolvedValueOnce({
        VersionId: 'existing-version', ContentLength: bytes.length,
        ChecksumSHA256: Buffer.from(sha256, 'hex').toString('base64'), ChecksumType: 'FULL_OBJECT', DeleteMarker: false,
      });

    const result = await writer(send).write(input);

    expect(send).toHaveBeenCalledTimes(2);
    const head = send.mock.calls[1][0] as HeadObjectCommand;
    expect(head).toBeInstanceOf(HeadObjectCommand);
    expect(head.input).toEqual({
      Bucket: 'private-media',
      Key: `processed/${input.assetId}/${input.processorVersion}/thumbnail.webp`,
      ChecksumMode: 'ENABLED',
    });
    expect(result.versionId).toBe('existing-version');
  });

  it('rejects an existing key whose full-object identity differs', async () => {
    const send = jest.fn()
      .mockRejectedValueOnce(Object.assign(new Error('precondition'), { name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } }))
      .mockResolvedValueOnce({
        VersionId: 'existing-version', ContentLength: bytes.length,
        ChecksumSHA256: Buffer.from('0'.repeat(64), 'hex').toString('base64'), ChecksumType: 'FULL_OBJECT',
      });

    await expect(writer(send).write(input)).rejects.toBeInstanceOf(ListingMediaVariantIntegrityError);
  });

  it('requires versioned storage and retries provider or conditional-conflict failures', async () => {
    const missingVersion = jest.fn().mockResolvedValue({ ChecksumSHA256: Buffer.from(sha256, 'hex').toString('base64') });
    await expect(writer(missingVersion).write(input)).rejects.toBeInstanceOf(ListingMediaVariantUnavailableError);

    const conflict = jest.fn().mockRejectedValue(Object.assign(new Error('conditional race'), {
      name: 'ConditionalRequestConflict', $metadata: { httpStatusCode: 409 },
    }));
    await expect(writer(conflict).write(input)).rejects.toBeInstanceOf(ListingMediaVariantUnavailableError);
  });

  it('aborts before writing and rejects malformed variants', async () => {
    const send = jest.fn();
    const abort = new AbortController();
    abort.abort();
    await expect(writer(send).write(input, abort.signal)).rejects.toBeInstanceOf(ListingMediaVariantUnavailableError);
    await expect(writer(send).write({ ...input, sha256: 'bad' })).rejects.toBeInstanceOf(ListingMediaVariantIntegrityError);
    expect(send).not.toHaveBeenCalled();
  });
});
