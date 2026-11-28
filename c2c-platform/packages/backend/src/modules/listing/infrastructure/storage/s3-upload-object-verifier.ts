import { HeadObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import type { UploadObjectExistence, UploadObjectExistenceChecker } from '../../application/expire-stale-upload-intents';

export type UploadObjectVerificationRequest = {
  bucket: string;
  key: string;
  versionId: string;
  expectedBytes: number;
  expectedSha256: string;
};

export type UploadObjectVerification = { status: 'VERIFIED' | 'MISSING' | 'MISMATCH' };

function isNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return candidate.name === 'NotFound' || candidate.name === 'NoSuchKey' ||
    candidate.$metadata?.httpStatusCode === 404;
}

/** Verifies only a version-pinned S3 object; LastModified is intentionally not treated as completion evidence. */
export class S3UploadObjectVerifier implements UploadObjectExistenceChecker {
  constructor(private readonly client: S3Client) {}

  async verify(request: UploadObjectVerificationRequest): Promise<UploadObjectVerification> {
    if (!request.bucket.trim() || !request.key.trim() || !request.versionId.trim() ||
      request.versionId === 'null' || !Number.isSafeInteger(request.expectedBytes) || request.expectedBytes < 1 ||
      !/^[0-9a-f]{64}$/.test(request.expectedSha256)) {
      return { status: 'MISMATCH' };
    }

    let response;
    try {
      response = await this.client.send(new HeadObjectCommand({
        Bucket: request.bucket,
        Key: request.key,
        VersionId: request.versionId,
        ChecksumMode: 'ENABLED',
      }));
    } catch (error) {
      if (isNotFound(error)) return { status: 'MISSING' };
      throw error;
    }

    const expectedChecksum = Buffer.from(request.expectedSha256, 'hex').toString('base64');
    if (response.DeleteMarker === true || response.VersionId !== request.versionId ||
      response.ContentLength !== request.expectedBytes || response.ChecksumSHA256 !== expectedChecksum ||
      response.ChecksumType !== 'FULL_OBJECT') {
      return { status: 'MISMATCH' };
    }
    return { status: 'VERIFIED' };
  }

  /** Checks only current-key existence for expiry reconciliation; it never infers upload completion time. */
  async checkCurrentObject(input: { bucket: string; key: string }): Promise<UploadObjectExistence> {
    if (!input.bucket.trim() || !input.key.trim()) return 'UNKNOWN';

    try {
      const response = await this.client.send(new HeadObjectCommand({
        Bucket: input.bucket,
        Key: input.key,
      }));
      return response.DeleteMarker === true ? 'UNKNOWN' : 'PRESENT';
    } catch (error) {
      if (isNotFound(error)) return 'MISSING';
      const candidate = error && typeof error === 'object'
        ? error as { $metadata?: { httpStatusCode?: unknown } }
        : undefined;
      // S3 can return 403 for a missing key when ListBucket is not allowed; that is not proof of absence.
      if (candidate?.$metadata?.httpStatusCode === 403) return 'UNKNOWN';
      throw error;
    }
  }
}
