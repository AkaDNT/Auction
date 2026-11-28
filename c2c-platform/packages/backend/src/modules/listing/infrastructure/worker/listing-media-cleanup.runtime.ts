import {
  BeforeApplicationShutdown,
  Logger,
  OnApplicationBootstrap,
} from '@nestjs/common';

import { DatabaseReadinessService } from '../../../../infrastructure/database/database.module';
import { CleanupListingMediaAssets } from '../../application/cleanup-listing-media-assets';
import { CleanupCancelledListingUploads } from '../../application/cleanup-cancelled-listing-uploads';

export class ListingMediaCleanupRuntime implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(ListingMediaCleanupRuntime.name);
  private controller: AbortController | undefined;
  private loop: Promise<void> | undefined;
  private started = false;
  private stopped = false;

  constructor(
    private readonly cleanup: CleanupListingMediaAssets,
    private readonly cleanupCancelledUploads: CleanupCancelledListingUploads,
    private readonly pollIntervalMs: number,
    private readonly readiness: DatabaseReadinessService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.readiness.assertIdentitySchemaReady();
    this.controller = new AbortController();
    this.started = true;
    this.loop = this.poll(this.controller.signal);
    this.logger.log(JSON.stringify({ level: 'info', event: 'listing.media_cleanup.started' }));
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.controller?.abort();
    await this.loop;
    this.stopped = true;
    this.logger.log(JSON.stringify({ level: 'info', event: 'listing.media_cleanup.stopped' }));
  }

  isStarted(): boolean {
    return this.started;
  }

  isStopped(): boolean {
    return this.stopped;
  }

  private async poll(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        let didWork = false;
        try {
          const result = await this.cleanupCancelledUploads.execute(signal);
          if (result.kind === 'CLEANED') {
            didWork = true;
            this.logger.log(JSON.stringify({ level: 'info', event: 'listing.cancelled_upload.cleanup_completed',
              intentId: result.intentId, objectCount: result.objectCount }));
          }
        } catch (error) {
          if (signal.aborted) break;
          const errorType = error instanceof Error ? error.name : 'UnknownError';
          this.logger.error(JSON.stringify({ level: 'error', event: 'listing.cancelled_upload.cleanup_failed', errorType }));
        }
        try {
          const result = await this.cleanup.execute(signal);
          if (result.kind !== 'NO_WORK') {
            didWork = true;
            this.logger.log(JSON.stringify({ level: 'info', event: 'listing.media_cleanup.completed',
              assetId: result.assetId, objectCount: result.objectCount }));
          }
        } catch (error) {
          if (signal.aborted) break;
          const errorType = error instanceof Error ? error.name : 'UnknownError';
          this.logger.error(JSON.stringify({ level: 'error', event: 'listing.media_cleanup.failed', errorType }));
        }
        if (!didWork) await this.delay(signal);
      } catch (error) {
        if (signal.aborted) break;
        const errorType = error instanceof Error ? error.name : 'UnknownError';
        this.logger.error(JSON.stringify({ level: 'error', event: 'listing.media_cleanup.failed', errorType }));
        await this.delay(signal);
      }
    }
  }

  private delay(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, this.pollIntervalMs);
      timer.unref();
      signal.addEventListener('abort', finish, { once: true });
    });
  }
}
