import type { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';

import { S3UploadObjectVerifier } from './s3-upload-object-verifier';

describe('S3UploadObjectVerifier SDK contract', () => {
  const sha256 = 'a'.repeat(64);
  const base64Checksum = Buffer.from(sha256, 'hex').toString('base64');
  const request = { bucket: 'quarantine-fixture', key: 'quarantine/owner/listing/intent',
    versionId: 'version-123', expectedBytes: 42, expectedSha256: sha256 };

  function verifierWith(send: jest.Mock): S3UploadObjectVerifier {
    const client = { send } as unknown as S3Client;
    return new S3UploadObjectVerifier(client);
  }

  it('pins HeadObject to the event version and requires a full-object SHA-256 and exact length', async () => {
    const send = jest.fn().mockResolvedValue({ VersionId: request.versionId, ContentLength: 42,
      ChecksumSHA256: base64Checksum, ChecksumType: 'FULL_OBJECT', DeleteMarker: false });

    await expect(verifierWith(send).verify(request)).resolves.toEqual({ status: 'VERIFIED' });
    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0][0] as HeadObjectCommand;
    expect(command.input).toEqual({ Bucket: request.bucket, Key: request.key,
      VersionId: request.versionId, ChecksumMode: 'ENABLED' });
  });

  it.each([
    ['version mismatch', { VersionId: 'other-version', ContentLength: 42, ChecksumSHA256: base64Checksum, ChecksumType: 'FULL_OBJECT' }],
    ['missing version', { ContentLength: 42, ChecksumSHA256: base64Checksum, ChecksumType: 'FULL_OBJECT' }],
    ['length mismatch', { VersionId: request.versionId, ContentLength: 41, ChecksumSHA256: base64Checksum, ChecksumType: 'FULL_OBJECT' }],
    ['missing checksum', { VersionId: request.versionId, ContentLength: 42, ChecksumType: 'FULL_OBJECT' }],
    ['composite checksum', { VersionId: request.versionId, ContentLength: 42, ChecksumSHA256: base64Checksum, ChecksumType: 'COMPOSITE' }],
    ['delete marker', { VersionId: request.versionId, ContentLength: 42, ChecksumSHA256: base64Checksum, ChecksumType: 'FULL_OBJECT', DeleteMarker: true }],
  ])('fails closed for %s', async (_label, response) => {
    const send = jest.fn().mockResolvedValue(response);
    await expect(verifierWith(send).verify(request)).resolves.toEqual({ status: 'MISMATCH' });
  });

  it('reports a not-yet-visible exact version as missing and propagates other provider errors', async () => {
    const missing = Object.assign(new Error('not found'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
    await expect(verifierWith(jest.fn().mockRejectedValue(missing)).verify(request))
      .resolves.toEqual({ status: 'MISSING' });
    const unavailable = Object.assign(new Error('provider unavailable'), { name: 'ServiceUnavailable', $metadata: { httpStatusCode: 503 } });
    await expect(verifierWith(jest.fn().mockRejectedValue(unavailable)).verify(request)).rejects.toBe(unavailable);
  });

  it('rejects an absent or null-version identity without calling S3', async () => {
    const send = jest.fn();
    const verifier = verifierWith(send);
    await expect(verifier.verify({ ...request, versionId: '' })).resolves.toEqual({ status: 'MISMATCH' });
    await expect(verifier.verify({ ...request, versionId: 'null' })).resolves.toEqual({ status: 'MISMATCH' });
    expect(send).not.toHaveBeenCalled();
  });

  it('checks current-key existence without treating LastModified as upload completion evidence', async () => {
    const send = jest.fn().mockResolvedValue({ VersionId: 'current-version', LastModified: new Date() });
    const verifier = verifierWith(send);

    await expect(verifier.checkCurrentObject({ bucket: request.bucket, key: request.key })).resolves.toBe('PRESENT');
    const command = send.mock.calls[0][0] as HeadObjectCommand;
    expect(command.input).toEqual({ Bucket: request.bucket, Key: request.key });
  });

  it('treats an explicit S3 404 as missing, but a permission-ambiguous 403 as unknown', async () => {
    const missing = Object.assign(new Error('not found'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
    const forbidden = Object.assign(new Error('forbidden'), { name: 'Forbidden', $metadata: { httpStatusCode: 403 } });

    await expect(verifierWith(jest.fn().mockRejectedValue(missing))
      .checkCurrentObject({ bucket: request.bucket, key: request.key })).resolves.toBe('MISSING');
    await expect(verifierWith(jest.fn().mockRejectedValue(forbidden))
      .checkCurrentObject({ bucket: request.bucket, key: request.key })).resolves.toBe('UNKNOWN');
  });

  it('does not interpret a current delete marker as proof that no version exists', async () => {
    const send = jest.fn().mockResolvedValue({ DeleteMarker: true });

    await expect(verifierWith(send).checkCurrentObject({ bucket: request.bucket, key: request.key }))
      .resolves.toBe('UNKNOWN');
  });
});
