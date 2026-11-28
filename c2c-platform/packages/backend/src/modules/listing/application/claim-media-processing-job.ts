export type ClaimedMediaProcessingJob = {
  id: string;
  intentId: string;
  assetId: string;
  sourceBucket: string;
  sourceKey: string;
  sourceVersionId: string;
  sourceSha256: string;
  sourceBytes: number;
  attempts: number;
  leaseOwner: string;
  leaseUntil: string;
  fencingToken: string;
};

export interface MediaProcessingJobClaimStore {
  claim(workerId: string): Promise<ClaimedMediaProcessingJob | null>;
}

export type MediaProcessingJobLease = Pick<ClaimedMediaProcessingJob, 'id' | 'leaseOwner' | 'fencingToken'>;
export type MediaProcessingFailureKind = 'INVALID_IMAGE' | 'INTEGRITY_FAILURE' | 'RETRYABLE_PROVIDER_FAILURE';
export type MediaProcessingFailureResult = 'RETRY_SCHEDULED' | 'TERMINAL_FAILURE' | 'STALE_LEASE';

export function mediaProcessingRetryDelaySeconds(attempt: number): number | null {
  return [5, 30, 120, 600][attempt - 1] ?? null;
}

export interface MediaProcessingJobLeaseStore extends MediaProcessingJobClaimStore {
  renew(lease: MediaProcessingJobLease): Promise<boolean>;
  recordFailure(lease: MediaProcessingJobLease, kind: MediaProcessingFailureKind,
    retryDelaySeconds: number | null): Promise<MediaProcessingFailureResult>;
}

export class ClaimMediaProcessingJob {
  constructor(private readonly jobs: MediaProcessingJobClaimStore) {}

  execute(workerId: string): Promise<ClaimedMediaProcessingJob | null> {
    if (!workerId.trim()) throw new Error('A worker identity is required.');
    return this.jobs.claim(workerId);
  }
}

export class RenewMediaProcessingJobLease {
  constructor(private readonly jobs: MediaProcessingJobLeaseStore) {}

  execute(lease: MediaProcessingJobLease): Promise<boolean> {
    return this.jobs.renew(lease);
  }
}

export class RecordMediaProcessingFailure {
  constructor(private readonly jobs: MediaProcessingJobLeaseStore) {}

  execute(lease: MediaProcessingJobLease, kind: MediaProcessingFailureKind,
    attempts: number): Promise<MediaProcessingFailureResult> {
    const retryDelaySeconds = kind === 'INVALID_IMAGE' || kind === 'INTEGRITY_FAILURE'
      ? null : mediaProcessingRetryDelaySeconds(attempts);
    return this.jobs.recordFailure(lease, kind, retryDelaySeconds);
  }
}
