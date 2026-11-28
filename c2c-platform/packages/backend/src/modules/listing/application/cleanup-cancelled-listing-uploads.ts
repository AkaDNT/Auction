export type CancelledUploadCleanupCandidate = {
  intentId: string;
  bucket: string;
  key: string;
  leaseOwner: string;
};

export interface CancelledUploadCleanupStore {
  claimNext(): Promise<CancelledUploadCleanupCandidate | null>;
  markCompleted(intentId: string, leaseOwner: string): Promise<boolean>;
}

export interface QuarantinedUploadOrphanCleaner {
  deleteAllVersions(bucket: string, key: string, intentId: string, signal?: AbortSignal): Promise<number>;
}

export type CancelledUploadCleanupResult =
  | { kind: 'NO_WORK' }
  | { kind: 'CLEANED'; intentId: string; objectCount: number };

export class CleanupCancelledListingUploads {
  constructor(
    private readonly store: CancelledUploadCleanupStore,
    private readonly cleaner: QuarantinedUploadOrphanCleaner,
  ) {}

  async execute(signal?: AbortSignal): Promise<CancelledUploadCleanupResult> {
    if (signal?.aborted) throw new Error('Cancelled upload cleanup was aborted.');
    const candidate = await this.store.claimNext();
    if (!candidate) return { kind: 'NO_WORK' };
    if (!candidate.intentId || !candidate.bucket.trim() || !candidate.key.trim() || !candidate.leaseOwner) {
      throw new Error('Cancelled upload cleanup candidate is invalid.');
    }
    const objectCount = await this.cleaner.deleteAllVersions(candidate.bucket, candidate.key,
      candidate.intentId, signal);
    if (signal?.aborted) throw new Error('Cancelled upload cleanup was aborted.');
    if (!await this.store.markCompleted(candidate.intentId, candidate.leaseOwner)) {
      throw new Error('Cancelled upload cleanup lease could not be finalized.');
    }
    return { kind: 'CLEANED', intentId: candidate.intentId, objectCount };
  }
}
