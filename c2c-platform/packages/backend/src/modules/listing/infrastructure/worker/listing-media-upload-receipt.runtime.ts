import {
  BeforeApplicationShutdown,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { S3Client } from '@aws-sdk/client-s3';
import { DeleteMessageCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';

import { DatabaseReadinessService } from '../../../../infrastructure/database/database.module';
import { AdmitUploadReceipt } from '../../application/admit-upload-receipt';
import { parseS3UploadNotification } from '../../application/parse-s3-upload-receipt';
import { LISTING_MEDIA_RECEIPT_LONG_POLL_SECONDS } from './listing-media-aws-client-options';
import type { ListingMediaUploadReceiptWorkerOptions } from './listing-media-upload-receipt.module';

const MESSAGE_VISIBILITY_SECONDS = 120;

export class ListingMediaUploadReceiptRuntime implements
  OnApplicationBootstrap, BeforeApplicationShutdown, OnApplicationShutdown {
  private readonly logger = new Logger(ListingMediaUploadReceiptRuntime.name);
  private controller: AbortController | undefined;
  private loop: Promise<void> | undefined;
  private started = false;
  private stopped = false;

  constructor(
    private readonly admission: AdmitUploadReceipt,
    private readonly options: ListingMediaUploadReceiptWorkerOptions,
    private readonly readiness: DatabaseReadinessService,
    private readonly sqsClient: SQSClient,
    private readonly s3Client: S3Client,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!this.options.receiptQueueUrl || !this.options.quarantineBucket) {
      throw new Error('The upload receipt runtime requires a configured queue and quarantine bucket.');
    }
    await this.readiness.assertIdentitySchemaReady();
    this.controller = new AbortController();
    this.started = true;
    this.loop = this.poll(this.controller.signal);
    this.logger.log(JSON.stringify({ level: 'info', event: 'listing.media_receipt_worker.started' }));
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.controller?.abort();
    await this.loop;
    this.stopped = true;
    this.logger.log(JSON.stringify({ level: 'info', event: 'listing.media_receipt_worker.stopped' }));
  }

  onApplicationShutdown(): void {
    this.sqsClient.destroy();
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
        const response = await this.sqsClient.send(new ReceiveMessageCommand({
          QueueUrl: this.options.receiptQueueUrl,
          MaxNumberOfMessages: 1,
          WaitTimeSeconds: LISTING_MEDIA_RECEIPT_LONG_POLL_SECONDS,
          VisibilityTimeout: MESSAGE_VISIBILITY_SECONDS,
        }), { abortSignal: signal });
        const message = response.Messages?.[0];
        if (!message) continue;
        if (signal.aborted) break;
        await this.processMessage(message, signal);
      } catch (error) {
        if (signal.aborted) break;
        this.logFailure('listing.media_receipt_worker.receive_failed', error);
        await this.delay(signal, 1_000);
      }
    }
  }

  private async processMessage(
    message: { Body?: string; ReceiptHandle?: string },
    signal: AbortSignal,
  ): Promise<void> {
    if (!message.Body || !message.ReceiptHandle) {
      this.logger.error(JSON.stringify({ level: 'error', event: 'listing.media_receipt_worker.message_invalid' }));
      return;
    }

    try {
      const envelope: unknown = JSON.parse(message.Body);
      const notification = parseS3UploadNotification(envelope, this.options.quarantineBucket!);
      if (notification.kind === 'TEST_EVENT') {
        if (signal.aborted) return;
        await this.sqsClient.send(new DeleteMessageCommand({
          QueueUrl: this.options.receiptQueueUrl,
          ReceiptHandle: message.ReceiptHandle,
        }), { abortSignal: signal });
        this.logger.log(JSON.stringify({
          level: 'info', event: 'listing.media_receipt_worker.test_event_acknowledged',
        }));
        return;
      }

      const outcomes: string[] = [];
      for (const receipt of notification.receipts) {
        if (signal.aborted) return;
        const result = await this.admission.execute(receipt);
        outcomes.push(result);
        if (result === 'PENDING') {
          this.logger.warn(JSON.stringify({ level: 'warn', event: 'listing.media_receipt_worker.awaiting_object' }));
          return;
        }
      }

      if (signal.aborted) return;
      await this.sqsClient.send(new DeleteMessageCommand({
        QueueUrl: this.options.receiptQueueUrl,
        ReceiptHandle: message.ReceiptHandle,
      }), { abortSignal: signal });
      this.logger.log(JSON.stringify({
        level: 'info', event: 'listing.media_receipt_worker.message_committed',
        recordCount: outcomes.length,
        admittedCount: outcomes.filter(result => result === 'ADMITTED').length,
        duplicateCount: outcomes.filter(result => result === 'DUPLICATE').length,
      }));
    } catch (error) {
      if (!signal.aborted) this.logFailure('listing.media_receipt_worker.message_deferred', error);
    }
  }

  private logFailure(event: string, error: unknown): void {
    const errorType = error instanceof Error ? error.name : 'UnknownError';
    this.logger.error(JSON.stringify({ level: 'error', event, errorType }));
  }

  private delay(signal: AbortSignal, milliseconds: number): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, milliseconds);
      timer.unref();
      signal.addEventListener('abort', finish, { once: true });
    });
  }
}
