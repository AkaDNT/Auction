export type StaleUploadIntentCandidate = {
  intentId: string;
  bucket: string;
  key: string;
  state: 'RESERVED' | 'RECONCILIATION_PENDING';
};

export type UploadObjectExistence = 'PRESENT' | 'MISSING' | 'UNKNOWN';

export interface StaleUploadIntentExpiryStore {
  findDueBatch(limit: number, afterIntentId: string | null): Promise<StaleUploadIntentCandidate[]>;
  expireIfStillDue(intentId: string): Promise<boolean>;
  markReconciliationPendingIfStillDue(intentId: string): Promise<boolean>;
}

export interface UploadObjectExistenceChecker {
  checkCurrentObject(input: { bucket: string; key: string }): Promise<UploadObjectExistence>;
}

export type StaleUploadIntentReconciliationResult = {
  expiredCount: number;
  pendingCount: number;
  unknownCount: number;
  deferredCount: number;
  deferredErrorTypes: string[];
  nextCursor: string | null;
};

/** Reconciles only after storage evidence; unknown or unavailable storage never releases capacity. */
export class ExpireStaleUploadIntents {
  constructor(
    private readonly store: StaleUploadIntentExpiryStore,
    private readonly storage: UploadObjectExistenceChecker,
  ) {}

  async execute(limit = 50, afterIntentId: string | null = null): Promise<StaleUploadIntentReconciliationResult> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new RangeError('Upload intent expiry batch size must be between 1 and 500.');
    }

    const candidates = await this.store.findDueBatch(limit, afterIntentId);
    const result: StaleUploadIntentReconciliationResult = {
      expiredCount: 0,
      pendingCount: 0,
      unknownCount: 0,
      deferredCount: 0,
      deferredErrorTypes: [],
      nextCursor: candidates.length === limit ? candidates[candidates.length - 1]!.intentId : null,
    };

    for (const candidate of candidates) {
      let existence: UploadObjectExistence;
      try {
        existence = await this.storage.checkCurrentObject({ bucket: candidate.bucket, key: candidate.key });
      } catch (error) {
        result.deferredCount += 1;
        const errorName = error instanceof Error ? error.name : 'UnknownError';
        const safeErrorType = /^[A-Za-z0-9_]{1,80}$/.test(errorName) ? errorName : 'UnknownError';
        if (!result.deferredErrorTypes.includes(safeErrorType)) result.deferredErrorTypes.push(safeErrorType);
        continue;
      }

      if (existence === 'MISSING') {
        if (await this.store.expireIfStillDue(candidate.intentId)) result.expiredCount += 1;
        continue;
      }

      if (candidate.state === 'RESERVED') {
        if (await this.store.markReconciliationPendingIfStillDue(candidate.intentId)) result.pendingCount += 1;
      } else {
        result.pendingCount += 1;
      }
      if (existence === 'UNKNOWN') result.unknownCount += 1;
    }

    return result;
  }
}
