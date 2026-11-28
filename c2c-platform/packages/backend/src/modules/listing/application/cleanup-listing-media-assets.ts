export type ListingMediaObjectIdentity = {
  bucket: string;
  key: string;
  versionId: string;
};

export type ClaimedListingMediaCleanup = {
  assetId: string;
  objects: ListingMediaObjectIdentity[];
};

export interface ListingMediaCleanupStore {
  /** Atomically tombstones one eligible asset or reclaims one existing tombstone. */
  claimNext(): Promise<ClaimedListingMediaCleanup | null>;
  /** Completes only an asset that is still DELETING. */
  markDeleted(assetId: string): Promise<boolean>;
}

export interface ListingMediaObjectDeleter {
  deleteVersion(object: ListingMediaObjectIdentity, signal?: AbortSignal): Promise<void>;
}

export type ListingMediaCleanupResult =
  | { kind: 'NO_WORK' }
  | { kind: 'DELETED'; assetId: string; objectCount: number };

export class CleanupListingMediaAssets {
  constructor(
    private readonly store: ListingMediaCleanupStore,
    private readonly deleter: ListingMediaObjectDeleter,
  ) {}

  async execute(signal?: AbortSignal): Promise<ListingMediaCleanupResult> {
    if (signal?.aborted) throw new Error('Listing media cleanup was aborted.');
    const cleanup = await this.store.claimNext();
    if (!cleanup) return { kind: 'NO_WORK' };
    if (!cleanup.assetId || cleanup.objects.length === 0 || cleanup.objects.some(object =>
      !object.bucket.trim() || !object.key.trim() || !object.versionId.trim() || object.versionId === 'null')) {
      throw new Error('Listing media cleanup inventory is invalid.');
    }

    for (const object of cleanup.objects) {
      if (signal?.aborted) throw new Error('Listing media cleanup was aborted.');
      await this.deleter.deleteVersion(object, signal);
    }
    if (signal?.aborted) throw new Error('Listing media cleanup was aborted.');
    if (!await this.store.markDeleted(cleanup.assetId)) {
      throw new Error('Listing media cleanup tombstone could not be finalized.');
    }
    return { kind: 'DELETED', assetId: cleanup.assetId, objectCount: cleanup.objects.length };
  }
}
