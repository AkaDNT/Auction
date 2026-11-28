import { InvalidS3UploadReceiptError, parseS3UploadNotification, parseS3UploadReceipt } from './parse-s3-upload-receipt';

describe('parseS3UploadReceipt', () => {
  const event = {
    eventSource: 'aws:s3',
    eventName: 'ObjectCreated:Put',
    eventTime: '2026-11-20T03:15:00.000Z',
    s3: {
      bucket: { name: 'auction-quarantine' },
      object: { key: 'quarantine%2Fowner%2Fimage+one.png', versionId: 'version-123' },
    },
  };

  it('normalizes the S3 event time and decodes the object key', () => {
    expect(parseS3UploadReceipt(event, 'auction-quarantine')).toEqual({
      bucket: 'auction-quarantine',
      key: 'quarantine/owner/image one.png',
      versionId: 'version-123',
      eventTime: '2026-11-20T03:15:00.000Z',
    });
  });

  it.each([
    ['wrong source', { ...event, eventSource: 'client' }],
    ['non-create event', { ...event, eventName: 'ObjectRemoved:Delete' }],
    ['wrong bucket', { ...event, s3: { ...event.s3, bucket: { name: 'other-bucket' } } }],
    ['missing version', { ...event, s3: { ...event.s3, object: { ...event.s3.object, versionId: undefined } } }],
    ['null version', { ...event, s3: { ...event.s3, object: { ...event.s3.object, versionId: 'null' } } }],
    ['invalid event time', { ...event, eventTime: 'not-a-timestamp' }],
    ['malformed encoded key', { ...event, s3: { ...event.s3, object: { ...event.s3.object, key: '%' } } }],
  ])('rejects %s', (_case, invalidEvent) => {
    expect(() => parseS3UploadReceipt(invalidEvent, 'auction-quarantine'))
      .toThrow(InvalidS3UploadReceiptError);
  });
});

describe('parseS3UploadNotification', () => {
  const record = {
    eventSource: 'aws:s3', eventName: 'ObjectCreated:Put', eventTime: '2026-11-20T03:15:00.000Z',
    s3: { bucket: { name: 'auction-quarantine' }, object: { key: 'quarantine%2Fimage.png', versionId: 'v1' } },
  };

  it('returns each trusted record in an S3 Records envelope', () => {
    expect(parseS3UploadNotification({ Records: [record, { ...record, s3: {
      ...record.s3, object: { ...record.s3.object, key: 'quarantine%2Fother.png', versionId: 'v2' },
    } }] }, 'auction-quarantine')).toEqual({
      kind: 'RECORDS',
      receipts: [
        { bucket: 'auction-quarantine', key: 'quarantine/image.png', versionId: 'v1', eventTime: record.eventTime },
        { bucket: 'auction-quarantine', key: 'quarantine/other.png', versionId: 'v2', eventTime: record.eventTime },
      ],
    });
  });

  it('recognizes the bucket-specific S3 notification test event as a control message', () => {
    expect(parseS3UploadNotification({
      Service: 'Amazon S3',
      Event: 's3:TestEvent',
      Time: '2026-11-20T03:15:00.000Z',
      Bucket: 'auction-quarantine',
      RequestId: 'request-123',
      HostId: 'host-123',
    }, 'auction-quarantine')).toEqual({ kind: 'TEST_EVENT' });
  });

  it.each([
    undefined,
    {},
    { Records: [] },
    { Records: [record, { ...record, eventName: 'ObjectRemoved:Delete' }] },
    { Service: 'Other service', Event: 's3:TestEvent', Bucket: 'auction-quarantine' },
    { Service: 'Amazon S3', Event: 's3:TestEvent', Time: '2026-11-20T03:15:00.000Z',
      Bucket: 'another-bucket', RequestId: 'request-123', HostId: 'host-123' },
    { Service: 'Amazon S3', Event: 's3:TestEvent', Time: 'not-a-timestamp',
      Bucket: 'auction-quarantine', RequestId: 'request-123', HostId: 'host-123' },
    { Service: 'Amazon S3', Event: 's3:TestEvent', Time: '2026-11-20T03:15:00.000Z',
      Bucket: 'auction-quarantine', RequestId: 'request-123', HostId: '' },
  ])(
    'rejects missing, empty, or partially invalid envelopes', value => {
      expect(() => parseS3UploadNotification(value, 'auction-quarantine'))
        .toThrow(InvalidS3UploadReceiptError);
    },
  );
});
