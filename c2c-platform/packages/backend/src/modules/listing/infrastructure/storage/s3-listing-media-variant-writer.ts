import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';
import type {
  ListingMediaVariantWrite,
  ListingMediaVariantWriter,
  StoredListingMediaVariant,
} from '../../application/write-listing-media-variant';
import {
  ListingMediaProcessingUnavailableError,
  ListingMediaVariantIntegrityError,
} from '../../application/listing-media-processing.errors';

export { ListingMediaVariantIntegrityError } from '../../application/listing-media-processing.errors';
export {
  ListingMediaProcessingUnavailableError as ListingMediaVariantUnavailableError,
} from '../../application/listing-media-processing.errors';

const SHA256_HEX = /^[0-9a-f]{64}$/;
const SAFE_VERSION = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const MAX_VARIANT_BYTES = 8 * 1024 * 1024;

function valid(variant: ListingMediaVariantWrite): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(variant.assetId) &&
    SAFE_VERSION.test(variant.processorVersion) && ['thumbnail', 'display'].includes(variant.name) &&
    Buffer.isBuffer(variant.bytes) && variant.bytes.length > 0 && variant.bytes.length <= MAX_VARIANT_BYTES &&
    SHA256_HEX.test(variant.sha256) && createHash('sha256').update(variant.bytes).digest('hex') === variant.sha256 &&
    Number.isInteger(variant.width) && variant.width > 0 && variant.width <= 1600 &&
    Number.isInteger(variant.height) && variant.height > 0 && variant.height <= 1600 &&
    variant.width * variant.height <= 24_000_000;
}

function isPreconditionFailed(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return candidate.name === 'PreconditionFailed' || candidate.$metadata?.httpStatusCode === 412;
}

function stored(variant: ListingMediaVariantWrite, bucket: string, key: string, versionId: string): StoredListingMediaVariant {
  return {
    assetId: variant.assetId,
    processorVersion: variant.processorVersion,
    name: variant.name,
    sha256: variant.sha256,
    width: variant.width,
    height: variant.height,
    bucket,
    key,
    versionId,
    sizeBytes: variant.bytes.length,
  };
}

export class S3ListingMediaVariantWriter implements ListingMediaVariantWriter {
  constructor(private readonly client: S3Client, private readonly bucket: string) {}

  async write(variant: ListingMediaVariantWrite, signal?: AbortSignal): Promise<StoredListingMediaVariant> {
    if (!valid(variant)) throw new ListingMediaVariantIntegrityError();
    if (!this.bucket.trim() || signal?.aborted) throw new ListingMediaProcessingUnavailableError();
    const key = `processed/${variant.assetId}/${variant.processorVersion}/${variant.name}.webp`;
    const checksum = Buffer.from(variant.sha256, 'hex').toString('base64');

    try {
      const result = await this.client.send(new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: variant.bytes,
        ContentLength: variant.bytes.length,
        ContentType: 'image/webp',
        ChecksumSHA256: checksum,
        IfNoneMatch: '*',
      }), { abortSignal: signal });
      if (signal?.aborted) throw new ListingMediaProcessingUnavailableError();
      if (!result.VersionId || result.VersionId === 'null') throw new ListingMediaProcessingUnavailableError();
      if (result.ChecksumSHA256 !== checksum) throw new ListingMediaVariantIntegrityError();
      return stored(variant, this.bucket, key, result.VersionId);
    } catch (error) {
      if (error instanceof ListingMediaProcessingUnavailableError || error instanceof ListingMediaVariantIntegrityError) {
        throw error;
      }
      if (!isPreconditionFailed(error)) throw new ListingMediaProcessingUnavailableError();
    }

    if (signal?.aborted) throw new ListingMediaProcessingUnavailableError();
    try {
      const existing = await this.client.send(new HeadObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ChecksumMode: 'ENABLED',
      }), { abortSignal: signal });
      if (signal?.aborted) throw new ListingMediaProcessingUnavailableError();
      if (existing.DeleteMarker || !existing.VersionId || existing.VersionId === 'null' ||
          existing.ContentLength !== variant.bytes.length || existing.ChecksumType !== 'FULL_OBJECT' ||
          existing.ChecksumSHA256 !== checksum) {
        throw new ListingMediaVariantIntegrityError();
      }
      return stored(variant, this.bucket, key, existing.VersionId);
    } catch (error) {
      if (error instanceof ListingMediaVariantIntegrityError || error instanceof ListingMediaProcessingUnavailableError) {
        throw error;
      }
      throw new ListingMediaProcessingUnavailableError();
    }
  }
}
