import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';

import type { ListingMediaObjectDeleter, ListingMediaObjectIdentity } from '../../application/cleanup-listing-media-assets';

export class S3VersionedMediaObjectDeleter implements ListingMediaObjectDeleter {
  constructor(private readonly client: S3Client) {}

  async deleteVersion(object: ListingMediaObjectIdentity, signal?: AbortSignal): Promise<void> {
    if (!object.bucket.trim() || !object.key.trim() || !object.versionId.trim() || object.versionId === 'null' ||
        signal?.aborted) {
      throw new Error('A valid, version-pinned media object is required for deletion.');
    }
    await this.client.send(new DeleteObjectCommand({
      Bucket: object.bucket,
      Key: object.key,
      VersionId: object.versionId,
    }), { abortSignal: signal });
  }
}
