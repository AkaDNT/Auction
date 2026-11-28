import { BeforeApplicationShutdown, Logger, OnApplicationBootstrap } from '@nestjs/common';

import { DatabaseReadinessService } from '../../../../infrastructure/database/database.module';
import { ExpireStaleUploadIntents } from '../../application/expire-stale-upload-intents';

export class ExpireStaleUploadIntentsRuntime implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(ExpireStaleUploadIntentsRuntime.name);
  private controller: AbortController | undefined;
  private loop: Promise<void> | undefined;
  private started = false;
  private stopped = false;
  private lastWarningAt = 0;
  private cursor: string | null = null;

  constructor(
    private readonly expireIntents: ExpireStaleUploadIntents,
    private readonly pollIntervalMs: number,
    private readonly readiness: DatabaseReadinessService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.readiness.assertIdentitySchemaReady();
    this.controller = new AbortController();
    this.started = true;
    this.loop = this.poll(this.controller.signal);
    this.logger.log(JSON.stringify({ level: 'info', event: 'listing.upload_intent_expiry.started' }));
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.controller?.abort();
    await this.loop;
    this.stopped = true;
    this.logger.log(JSON.stringify({ level: 'info', event: 'listing.upload_intent_expiry.stopped' }));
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
        const result = await this.expireIntents.execute(50, this.cursor);
        this.cursor = result.nextCursor;
        if (result.expiredCount > 0) {
          this.logger.log(JSON.stringify({ level: 'info', event: 'listing.upload_intent_expiry.completed',
            expiredCount: result.expiredCount }));
        }
        if (result.pendingCount > 0 || result.deferredCount > 0) {
          this.logPendingEvidence(result.pendingCount, result.unknownCount, result.deferredCount,
            result.deferredErrorTypes);
        }
        if (result.expiredCount === 0) await this.delay(signal);
      } catch (error) {
        if (signal.aborted) break;
        const errorType = error instanceof Error ? error.name : 'UnknownError';
        this.logger.error(JSON.stringify({ level: 'error', event: 'listing.upload_intent_expiry.failed', errorType }));
        await this.delay(signal);
      }
    }
  }

  private logPendingEvidence(
    pendingCount: number,
    unknownCount: number,
    deferredCount: number,
    deferredErrorTypes: string[],
  ): void {
    const now = Date.now();
    if (now - this.lastWarningAt < 60_000) return;
    this.lastWarningAt = now;
    this.logger.warn(JSON.stringify({ level: 'warn', event: 'listing.upload_intent_expiry.evidence_pending',
      pendingCount, unknownCount, deferredCount, deferredErrorTypes }));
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
