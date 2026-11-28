import { createHash } from 'node:crypto';

import {
  ClaimMediaProcessingJob,
  RecordMediaProcessingFailure,
  RenewMediaProcessingJobLease,
  type ClaimedMediaProcessingJob,
  type MediaProcessingJobLeaseStore,
} from './claim-media-processing-job';
import type { ListingMediaProcessingFinalizer } from './finalize-listing-media-processing';
import {
  InvalidListingImageError,
  ListingMediaProcessingUnavailableError,
  ListingMediaVariantIntegrityError,
  MediaSourceIntegrityError,
} from './listing-media-processing.errors';
import type { ListingMediaSourceDownloader } from './download-listing-media-source';
import type { ListingMediaVariantWriter } from './write-listing-media-variant';

export type DecodedListingImage = {
  detectedContentType: 'image/jpeg' | 'image/png' | 'image/webp';
  width: number;
  height: number;
  processorVersion: string;
  variants: Array<{ name: 'thumbnail' | 'display'; bytes: Buffer; width: number; height: number }>;
};

export interface ListingMediaImageProcessor {
  decode(source: Buffer, signal?: AbortSignal): Promise<DecodedListingImage>;
}

export type ListingMediaJobProcessResult =
  | 'NO_WORK'
  | 'READY_AND_ATTACHED'
  | 'READY_UNATTACHED'
  | 'RETRY_SCHEDULED'
  | 'TERMINAL_FAILURE'
  | 'LEASE_LOST';

export type MediaProcessingJobObservation = {
  event: 'listing.media.job.started' | 'listing.media.job.stage_completed' |
    'listing.media.job.failed' | 'listing.media.job.completed' | 'listing.media.job.lease_lost';
  jobId: string;
  intentId: string;
  assetId: string;
  attempt: number;
  stage: 'claim' | 'source_download' | 'image_decode' | 'variant_write' | 'finalize' | 'job';
  durationMs: number;
  errorCategory?: string;
  result?: ListingMediaJobProcessResult;
};

export type MediaProcessingJobObserver = (observation: MediaProcessingJobObservation) => void;

export class ProcessListingMediaJob {
  private readonly claim: ClaimMediaProcessingJob;
  private readonly renew: RenewMediaProcessingJobLease;
  private readonly recordFailure: RecordMediaProcessingFailure;

  constructor(
    private readonly jobs: MediaProcessingJobLeaseStore,
    private readonly sourceDownloader: ListingMediaSourceDownloader,
    private readonly imageProcessor: ListingMediaImageProcessor,
    private readonly variantWriter: ListingMediaVariantWriter,
    private readonly finalizer: ListingMediaProcessingFinalizer,
    private readonly heartbeatIntervalMs = 15_000,
  ) {
    if (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 1) {
      throw new RangeError('Media worker heartbeat interval must be a positive integer.');
    }
    this.claim = new ClaimMediaProcessingJob(jobs);
    this.renew = new RenewMediaProcessingJobLease(jobs);
    this.recordFailure = new RecordMediaProcessingFailure(jobs);
  }

  async execute(workerId: string, shutdownSignal?: AbortSignal,
    observe?: MediaProcessingJobObserver): Promise<ListingMediaJobProcessResult> {
    if (shutdownSignal?.aborted) return 'NO_WORK';
    const claimStartedAt = Date.now();
    const job = await this.claim.execute(workerId);
    if (!job) return 'NO_WORK';
    this.observe(observe, job, 'listing.media.job.started', 'claim', Date.now() - claimStartedAt);

    const leaseLost = new AbortController();
    const signal = shutdownSignal
      ? AbortSignal.any([leaseLost.signal, shutdownSignal])
      : leaseLost.signal;
    let renewalInFlight: Promise<void> | null = null;
    const heartbeat = setInterval(() => {
      if (renewalInFlight || signal.aborted) return;
      renewalInFlight = this.renew.execute(job).then(renewed => {
        if (!renewed) leaseLost.abort();
      }).catch(() => {
        leaseLost.abort();
      }).finally(() => {
        renewalInFlight = null;
      });
    }, this.heartbeatIntervalMs);
    heartbeat.unref();

    let stage: MediaProcessingJobObservation['stage'] = 'source_download';
    let stageStartedAt = Date.now();
    try {
      const source = await this.sourceDownloader.download({
        bucket: job.sourceBucket,
        key: job.sourceKey,
        versionId: job.sourceVersionId,
        expectedBytes: job.sourceBytes,
        expectedSha256: job.sourceSha256,
      }, signal);
      this.observe(observe, job, 'listing.media.job.stage_completed', stage, Date.now() - stageStartedAt);
      if (signal.aborted) return this.abortResult(job, leaseLost.signal.aborted);

      stage = 'image_decode';
      stageStartedAt = Date.now();
      const decoded = await this.imageProcessor.decode(source, signal);
      this.observe(observe, job, 'listing.media.job.stage_completed', stage, Date.now() - stageStartedAt);
      if (signal.aborted) return this.abortResult(job, leaseLost.signal.aborted);

      stage = 'variant_write';
      stageStartedAt = Date.now();
      const storedVariants = [];
      for (const variant of decoded.variants) {
        const sha256 = createHash('sha256').update(variant.bytes).digest('hex');
        storedVariants.push(await this.variantWriter.write({
          assetId: job.assetId,
          processorVersion: decoded.processorVersion,
          name: variant.name,
          bytes: variant.bytes,
          sha256,
          width: variant.width,
          height: variant.height,
        }, signal));
        if (signal.aborted) return this.abortResult(job, leaseLost.signal.aborted);
      }
      this.observe(observe, job, 'listing.media.job.stage_completed', stage, Date.now() - stageStartedAt);

      stage = 'finalize';
      stageStartedAt = Date.now();
      const finalized = await this.finalizer.finalize({
        lease: job,
        assetId: job.assetId,
        detectedContentType: decoded.detectedContentType,
        width: decoded.width,
        height: decoded.height,
        processorVersion: decoded.processorVersion,
        variants: storedVariants,
      });
      this.observe(observe, job, 'listing.media.job.stage_completed', stage, Date.now() - stageStartedAt);
      const result = finalized === 'STALE_LEASE' ? 'LEASE_LOST' : finalized;
      this.observe(observe, job,
        result === 'LEASE_LOST' ? 'listing.media.job.lease_lost' : 'listing.media.job.completed',
        'job', Date.now() - claimStartedAt, undefined, result);
      return result;
    } catch (error) {
      const kind = this.failureKind(error);
      this.observe(observe, job, 'listing.media.job.failed', stage, Date.now() - stageStartedAt,
        kind ?? (error instanceof Error ? error.name : 'UnknownError'));
      if (leaseLost.signal.aborted) {
        this.observe(observe, job, 'listing.media.job.lease_lost', 'job', Date.now() - claimStartedAt,
          undefined, 'LEASE_LOST');
        return 'LEASE_LOST';
      }
      if (shutdownSignal?.aborted) {
        const result = await this.abortResult(job, false);
        this.observe(observe, job, 'listing.media.job.completed', 'job', Date.now() - claimStartedAt,
          undefined, result);
        return result;
      }
      if (!kind) throw error;
      const result = await this.recordFailureResult(job, kind);
      this.observe(observe, job, result === 'LEASE_LOST' ? 'listing.media.job.lease_lost' :
        kind === 'INVALID_IMAGE' || kind === 'INTEGRITY_FAILURE' ? 'listing.media.job.failed' :
          'listing.media.job.completed', 'job', Date.now() - claimStartedAt,
      kind, result);
      return result;
    } finally {
      clearInterval(heartbeat);
      if (renewalInFlight) await renewalInFlight;
    }
  }

  private observe(observer: MediaProcessingJobObserver | undefined, job: ClaimedMediaProcessingJob,
    event: MediaProcessingJobObservation['event'], stage: MediaProcessingJobObservation['stage'],
    durationMs: number, errorCategory?: string, result?: ListingMediaJobProcessResult): void {
    if (!observer) return;
    try {
      observer({ event, jobId: job.id, intentId: job.intentId, assetId: job.assetId,
        attempt: job.attempts, stage, durationMs: Math.max(0, durationMs),
        ...(errorCategory ? { errorCategory } : {}), ...(result ? { result } : {}) });
    } catch {
      // Logging/metrics must never change the durable processing outcome.
    }
  }

  private failureKind(error: unknown): 'INVALID_IMAGE' | 'INTEGRITY_FAILURE' | 'RETRYABLE_PROVIDER_FAILURE' | null {
    if (error instanceof InvalidListingImageError) return 'INVALID_IMAGE';
    if (error instanceof MediaSourceIntegrityError || error instanceof ListingMediaVariantIntegrityError) {
      return 'INTEGRITY_FAILURE';
    }
    if (error instanceof ListingMediaProcessingUnavailableError) return 'RETRYABLE_PROVIDER_FAILURE';
    return null;
  }

  private async abortResult(job: ClaimedMediaProcessingJob,
    leaseLost: boolean): Promise<ListingMediaJobProcessResult> {
    if (leaseLost) return 'LEASE_LOST';
    return this.recordFailureResult(job, 'RETRYABLE_PROVIDER_FAILURE');
  }

  private async recordFailureResult(job: ClaimedMediaProcessingJob,
    kind: 'INVALID_IMAGE' | 'INTEGRITY_FAILURE' | 'RETRYABLE_PROVIDER_FAILURE')
    : Promise<ListingMediaJobProcessResult> {
    const result = await this.recordFailure.execute(job, kind, job.attempts);
    return result === 'STALE_LEASE' ? 'LEASE_LOST' : result;
  }
}
