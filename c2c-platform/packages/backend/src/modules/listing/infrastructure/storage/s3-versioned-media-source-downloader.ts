import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';

import type {
  ListingMediaSourceDownloader,
  VersionedListingMediaSource,
} from '../../application/download-listing-media-source';
import {
  ListingMediaProcessingUnavailableError,
  MediaSourceIntegrityError,
} from '../../application/listing-media-processing.errors';

const MAX_SOURCE_BYTES = 8 * 1024 * 1024;

export { MediaSourceIntegrityError } from '../../application/listing-media-processing.errors';
export {
  ListingMediaProcessingUnavailableError as MediaSourceUnavailableError,
} from '../../application/listing-media-processing.errors';

type NodeBody = AsyncIterable<Uint8Array> & {
  destroy?: (error?: Error) => void;
  cancel?: () => Promise<void>;
};

function stopBody(body: unknown): void {
  if (!body || typeof body !== 'object') return;
  const stream = body as NodeBody;
  try {
    if (typeof stream.destroy === 'function') stream.destroy();
    else if (typeof stream.cancel === 'function') void stream.cancel();
  } catch {
    // The original integrity error is the useful and safe failure to report.
  }
}

export class S3VersionedMediaSourceDownloader implements ListingMediaSourceDownloader {
  constructor(private readonly client: S3Client, private readonly quarantineBucket?: string) {}

  async download(source: VersionedListingMediaSource, signal?: AbortSignal): Promise<Buffer> {
    if (this.quarantineBucket && source.bucket !== this.quarantineBucket) {
      throw new MediaSourceIntegrityError();
    }
    if (signal?.aborted) throw new ListingMediaProcessingUnavailableError();
    if (!source.bucket.trim() || !source.key.trim() || !source.versionId.trim() ||
        !Number.isSafeInteger(source.expectedBytes) || source.expectedBytes < 1 ||
        source.expectedBytes > MAX_SOURCE_BYTES || !/^[0-9a-f]{64}$/.test(source.expectedSha256)) {
      throw new MediaSourceIntegrityError();
    }

    let response;
    try {
      response = await this.client.send(new GetObjectCommand({
        Bucket: source.bucket,
        Key: source.key,
        VersionId: source.versionId,
        ChecksumMode: 'ENABLED',
      }), { abortSignal: signal });
    } catch {
      throw new ListingMediaProcessingUnavailableError();
    }

    const body = response.Body as unknown as NodeBody | undefined;
    if (signal?.aborted) {
      stopBody(body);
      throw new ListingMediaProcessingUnavailableError();
    }
    if (response.VersionId !== source.versionId) {
      stopBody(body);
      throw new MediaSourceIntegrityError();
    }
    if (response.ContentLength !== source.expectedBytes) {
      stopBody(body);
      throw new MediaSourceIntegrityError();
    }
    if (!body || typeof body[Symbol.asyncIterator] !== 'function') {
      stopBody(body);
      throw new ListingMediaProcessingUnavailableError();
    }

    const chunks: Buffer[] = [];
    const hash = createHash('sha256');
    let totalBytes = 0;
    const abortBody = () => stopBody(body);
    signal?.addEventListener('abort', abortBody, { once: true });
    try {
      for await (const chunk of body) {
        if (!(chunk instanceof Uint8Array)) throw new ListingMediaProcessingUnavailableError();
        totalBytes += chunk.byteLength;
        if (totalBytes > MAX_SOURCE_BYTES || totalBytes > source.expectedBytes) {
          stopBody(body);
          throw new MediaSourceIntegrityError();
        }
        const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        hash.update(bytes);
        chunks.push(bytes);
      }
    } catch (error) {
      stopBody(body);
      if (error instanceof MediaSourceIntegrityError || error instanceof ListingMediaProcessingUnavailableError) throw error;
      throw new ListingMediaProcessingUnavailableError();
    } finally {
      signal?.removeEventListener('abort', abortBody);
    }

    if (signal?.aborted) throw new ListingMediaProcessingUnavailableError();

    if (totalBytes !== source.expectedBytes || hash.digest('hex') !== source.expectedSha256) {
      throw new MediaSourceIntegrityError();
    }
    return Buffer.concat(chunks, totalBytes);
  }
}
