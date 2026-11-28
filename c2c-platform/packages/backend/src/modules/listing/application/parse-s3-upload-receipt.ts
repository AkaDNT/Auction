export type TrustedS3UploadReceipt = {
  bucket: string;
  key: string;
  versionId: string;
  eventTime: string;
};

export type ParsedS3UploadNotification =
  | { kind: 'TEST_EVENT' }
  | { kind: 'RECORDS'; receipts: TrustedS3UploadReceipt[] };

export class InvalidS3UploadReceiptError extends Error {
  constructor() {
    super('The storage receipt is invalid.');
    this.name = 'InvalidS3UploadReceiptError';
  }
}

/** Parses an S3 notification only after its queue transport has been trusted by the caller. */
export function parseS3UploadReceipt(value: unknown, expectedBucket: string): TrustedS3UploadReceipt {
  if (!value || typeof value !== 'object' || !expectedBucket.trim()) throw new InvalidS3UploadReceiptError();
  const record = value as Record<string, unknown>;
  const s3 = record.s3 as Record<string, unknown> | undefined;
  const bucket = s3?.bucket as Record<string, unknown> | undefined;
  const object = s3?.object as Record<string, unknown> | undefined;
  const bucketName = bucket?.name;
  const encodedKey = object?.key;
  const versionId = object?.versionId;
  const eventTime = record.eventTime;

  if (record.eventSource !== 'aws:s3' || typeof record.eventName !== 'string' ||
    !record.eventName.startsWith('ObjectCreated:') || bucketName !== expectedBucket ||
    typeof encodedKey !== 'string' || typeof versionId !== 'string' || !versionId.trim() ||
    versionId === 'null' || typeof eventTime !== 'string' || !Number.isFinite(Date.parse(eventTime))) {
    throw new InvalidS3UploadReceiptError();
  }

  let key: string;
  try {
    key = decodeURIComponent(encodedKey.replace(/\+/g, ' '));
  } catch {
    throw new InvalidS3UploadReceiptError();
  }
  if (!key.trim()) throw new InvalidS3UploadReceiptError();

  return { bucket: expectedBucket, key, versionId, eventTime: new Date(eventTime).toISOString() };
}

export function parseS3UploadNotification(value: unknown, expectedBucket: string): ParsedS3UploadNotification {
  if (!value || typeof value !== 'object' || !expectedBucket.trim()) {
    throw new InvalidS3UploadReceiptError();
  }

  const envelope = value as Record<string, unknown>;
  if (envelope.Service === 'Amazon S3' && envelope.Event === 's3:TestEvent') {
    if (envelope.Bucket !== expectedBucket || typeof envelope.Time !== 'string' ||
      !Number.isFinite(Date.parse(envelope.Time)) || typeof envelope.RequestId !== 'string' ||
      !envelope.RequestId.trim() || typeof envelope.HostId !== 'string' || !envelope.HostId.trim()) {
      throw new InvalidS3UploadReceiptError();
    }
    return { kind: 'TEST_EVENT' };
  }

  if (!Array.isArray(envelope.Records)) throw new InvalidS3UploadReceiptError();
  const records = envelope.Records;
  if (records.length === 0) throw new InvalidS3UploadReceiptError();
  return { kind: 'RECORDS', receipts: records.map(record => parseS3UploadReceipt(record, expectedBucket)) };
}
