import { DeleteObjectsCommand, ListObjectVersionsCommand, type S3Client } from '@aws-sdk/client-s3';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class S3QuarantinedUploadOrphanCleaner {
  constructor(private readonly client: S3Client, private readonly quarantineBucket: string) {}

  async deleteAllVersions(bucket: string, key: string, intentId: string, signal?: AbortSignal): Promise<number> {
    if (bucket !== this.quarantineBucket || !this.quarantineBucket.trim() || !UUID.test(intentId) ||
        !this.isIntentKey(key, intentId) || signal?.aborted) {
      throw new Error('A valid quarantine identity is required for orphan cleanup.');
    }

    let keyMarker: string | undefined;
    let versionIdMarker: string | undefined;
    let deletedCount = 0;
    while (true) {
      if (signal?.aborted) throw new Error('Quarantined upload cleanup was aborted.');
      const page = await this.client.send(new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: key,
        ...(keyMarker ? { KeyMarker: keyMarker } : {}),
        ...(versionIdMarker ? { VersionIdMarker: versionIdMarker } : {}),
      }), { abortSignal: signal });
      const matching = [
        ...(page.Versions ?? []).filter(entry => entry.Key === key),
        ...(page.DeleteMarkers ?? []).filter(entry => entry.Key === key),
      ];
      if (matching.some(entry => !entry.VersionId?.trim() || entry.VersionId === 'null')) {
        throw new Error('Quarantine object cleanup requires version-pinned storage entries.');
      }
      if (matching.length > 0) {
        const result = await this.client.send(new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: matching.map(entry => ({ Key: key, VersionId: entry.VersionId! })), Quiet: true },
        }), { abortSignal: signal });
        if (result.Errors?.length) throw new Error('S3 provider deletion returned partial failures.');
        deletedCount += matching.length;
      }
      if (!page.IsTruncated) return deletedCount;
      const nextKeyMarker = page.NextKeyMarker;
      const nextVersionIdMarker = page.NextVersionIdMarker;
      if ((!nextKeyMarker && !nextVersionIdMarker) ||
          (nextKeyMarker === keyMarker && nextVersionIdMarker === versionIdMarker)) {
        throw new Error('S3 version listing returned an incomplete pagination cursor.');
      }
      keyMarker = nextKeyMarker;
      versionIdMarker = nextVersionIdMarker;
    }
  }

  private isIntentKey(key: string, intentId: string): boolean {
    const parts = key.split('/');
    return parts.length === 4 && parts[0] === 'quarantine' && UUID.test(parts[1]!) && UUID.test(parts[2]!) &&
      parts[3] === intentId;
  }
}
