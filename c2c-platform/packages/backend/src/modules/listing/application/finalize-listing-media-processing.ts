import type { MediaProcessingJobLease } from './claim-media-processing-job';
import type { StoredListingMediaVariant } from './write-listing-media-variant';

export type ListingMediaProcessingFinalization = {
  lease: MediaProcessingJobLease;
  assetId: string;
  detectedContentType: 'image/jpeg' | 'image/png' | 'image/webp';
  width: number;
  height: number;
  processorVersion: string;
  variants: StoredListingMediaVariant[];
};

export type ListingMediaFinalizationResult = 'READY_AND_ATTACHED' | 'READY_UNATTACHED' | 'STALE_LEASE';

export interface ListingMediaProcessingFinalizer {
  finalize(input: ListingMediaProcessingFinalization): Promise<ListingMediaFinalizationResult>;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

function isValid(input: ListingMediaProcessingFinalization): boolean {
  const variants = input.variants;
  if (!/^[0-9a-f-]{36}$/i.test(input.assetId) || !['image/jpeg', 'image/png', 'image/webp'].includes(input.detectedContentType) ||
      !Number.isInteger(input.width) || !Number.isInteger(input.height) || input.width < 1 || input.height < 1 ||
      input.width > 24_000 || input.height > 24_000 || input.width * input.height > 24_000_000 ||
      !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(input.processorVersion) || !Array.isArray(variants) || variants.length !== 2) {
    return false;
  }
  const byName = new Map(variants.map(variant => [variant.name, variant]));
  if (byName.size !== 2 || !byName.has('thumbnail') || !byName.has('display')) return false;
  let totalBytes = 0;
  for (const variant of variants) {
    const maxDimension = variant.name === 'thumbnail' ? 480 : 1600;
    if (variant.assetId !== input.assetId || variant.processorVersion !== input.processorVersion ||
        !variant.bucket.trim() || !variant.key.trim() || !variant.versionId.trim() ||
        !SHA256_HEX.test(variant.sha256) || !Number.isInteger(variant.sizeBytes) ||
        variant.sizeBytes < 1 || variant.sizeBytes > 8 * 1024 * 1024 ||
        !Number.isInteger(variant.width) || !Number.isInteger(variant.height) ||
        variant.width < 1 || variant.height < 1 || variant.width > maxDimension || variant.height > maxDimension) {
      return false;
    }
    totalBytes += variant.sizeBytes;
  }
  return totalBytes <= 8 * 1024 * 1024;
}

export class InvalidListingMediaFinalizationError extends Error {
  constructor() {
    super('The processed media result is invalid.');
    this.name = 'InvalidListingMediaFinalizationError';
  }
}

export class FinalizeListingMediaProcessing {
  constructor(private readonly finalizer: ListingMediaProcessingFinalizer) {}

  execute(input: ListingMediaProcessingFinalization): Promise<ListingMediaFinalizationResult> {
    if (!isValid(input)) throw new InvalidListingMediaFinalizationError();
    return this.finalizer.finalize(input);
  }
}
