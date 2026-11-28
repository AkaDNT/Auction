# Worker scaffold

The worker is a NestJS application context with no public HTTP listener. Listing media processing is disabled unless `MEDIA_PROCESSING_ENABLED=true`.

When enabled, the process validates the database migration state, processes durable media jobs, and cleans unreferenced media assets after their 24-hour grace period. Cleanup records a `DELETING` tombstone before deleting the exact S3 object versions and can resume after a provider failure or restart. All registered worker loops stop on shutdown. Set `AWS_REGION` (or `AWS_DEFAULT_REGION`), `MEDIA_QUARANTINE_BUCKET`, and `MEDIA_PROCESSED_BUCKET`. `MEDIA_PROCESSING_POLL_INTERVAL_MS` is optional and defaults to 5000; accepted range is 100–60000 milliseconds. AWS credentials are supplied through the standard SDK provider chain by the runtime environment.

Set `MEDIA_RECEIPT_QUEUE_URL` to enable the separate upload-receipt consumer. It long-polls one SQS message at a time, verifies each exact S3 object version, commits admission and the processing job to PostgreSQL, then deletes the queue message. Missing objects and processing errors leave the message for SQS redelivery; malformed messages must reach a configured DLQ through the queue redrive policy. The consumer assumes the queue is private and its resource policy only permits notifications from the intended quarantine bucket/account. The application does not establish or verify that AWS queue policy; verify it in IaC and a sandbox before enabling this setting.

Run from the workspace root with `npm run dev --workspace worker`. The process opens no public port. Local and CI contract tests use isolated PostgreSQL and do not call S3; the enabled worker needs an approved AWS role and correctly scoped bucket permissions before it can process real objects.
