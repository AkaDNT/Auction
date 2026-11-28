import { randomUUID } from 'node:crypto';

import {
  BeforeApplicationShutdown,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { S3Client } from '@aws-sdk/client-s3';

import { DatabaseReadinessService } from '../../../../infrastructure/database/database.module';
import { ProcessListingMediaJob } from '../../application/process-listing-media-job';

export class MediaProcessingWorkerRuntime implements
  OnApplicationBootstrap, BeforeApplicationShutdown, OnApplicationShutdown {
  private readonly logger = new Logger(MediaProcessingWorkerRuntime.name);
  private readonly workerId = randomUUID();
  private controller: AbortController | undefined;
  private loop: Promise<void> | undefined;
  private started = false;
  private stopped = false;

  constructor(
    private readonly processor: ProcessListingMediaJob,
    private readonly pollIntervalMs: number,
    private readonly readiness: DatabaseReadinessService,
    private readonly s3Client: S3Client,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.readiness.assertIdentitySchemaReady();
    this.controller = new AbortController();
    this.started = true;
    this.loop = this.poll(this.controller.signal);
    this.logger.log(JSON.stringify({ level: 'info', event: 'listing.media_worker.started' }));
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.controller?.abort();
    await this.loop;
    this.stopped = true;
    this.logger.log(JSON.stringify({ level: 'info', event: 'listing.media_worker.stopped' }));
  }

  onApplicationShutdown(): void {
    this.s3Client.destroy();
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
        const result = await this.processor.execute(this.workerId, signal, observation => {
          const line = JSON.stringify({ level: observation.event.endsWith('.failed') ? 'error' : 'info', ...observation });
          if (observation.event.endsWith('.failed')) this.logger.error(line);
          else this.logger.log(line);
        });
        if (result === 'NO_WORK') await this.delay(signal);
      } catch (error) {
        const errorType = error instanceof Error ? error.name : 'UnknownError';
        const driverError = error && typeof error === 'object' && 'driverError' in error
          ? (error as { driverError?: { code?: unknown } }).driverError
          : undefined;
        const errorCode = typeof driverError?.code === 'string' && /^[A-Z0-9_]+$/.test(driverError.code)
          ? driverError.code
          : undefined;
        this.logger.error(JSON.stringify({ level: 'error', event: 'listing.media_worker.poll_failed', errorType,
          ...(errorCode ? { errorCode } : {}) }));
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
