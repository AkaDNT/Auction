import {
  DeleteObjectsCommand,
  ListObjectVersionsCommand,
  S3Client,
} from '@aws-sdk/client-s3';

import { S3QuarantinedUploadOrphanCleaner } from './s3-quarantined-upload-orphan-cleaner';

describe('S3QuarantinedUploadOrphanCleaner', () => {
  const intentId = '11111111-1111-4111-8111-111111111111';
  const key = `quarantine/22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333/${intentId}`;

  it('lists every page for the exact key and deletes each exact object version and delete marker', async () => {
    let listCount = 0;
    const send = jest.fn((command: unknown) => {
      if (command instanceof ListObjectVersionsCommand) {
        listCount += 1;
        return Promise.resolve(listCount === 1
          ? { Versions: [{ Key: key, VersionId: 'version-a' }],
            DeleteMarkers: [{ Key: key, VersionId: 'marker-b' }],
            NextKeyMarker: key, NextVersionIdMarker: 'marker-b', IsTruncated: true }
          : { Versions: [{ Key: `${key}-neighbor`, VersionId: 'neighbor' },
            { Key: key, VersionId: 'version-c' }], IsTruncated: false });
      }
      return Promise.resolve({});
    });
    const client = { send } as unknown as S3Client;
    const cleaner = new S3QuarantinedUploadOrphanCleaner(client, 'private-quarantine');

    await expect(cleaner.deleteAllVersions('private-quarantine', key, intentId)).resolves.toBe(3);
    const listCommands = send.mock.calls.map(([command]) => command).filter(command =>
      command instanceof ListObjectVersionsCommand) as ListObjectVersionsCommand[];
    const deleteCommands = send.mock.calls.map(([command]) => command).filter(command =>
      command instanceof DeleteObjectsCommand) as DeleteObjectsCommand[];
    expect(listCommands.map(command => command.input)).toEqual([
      { Bucket: 'private-quarantine', Prefix: key },
      { Bucket: 'private-quarantine', Prefix: key, KeyMarker: key, VersionIdMarker: 'marker-b' },
    ]);
    expect(deleteCommands.map(command => command.input.Delete?.Objects)).toEqual([
      [{ Key: key, VersionId: 'version-a' }, { Key: key, VersionId: 'marker-b' }],
      [{ Key: key, VersionId: 'version-c' }],
    ]);
  });

  it('fails closed on unversioned matching entries without deleting anything', async () => {
    const send = jest.fn().mockResolvedValue({ Versions: [{ Key: key, VersionId: 'null' }] });
    const cleaner = new S3QuarantinedUploadOrphanCleaner({ send } as unknown as S3Client, 'private-quarantine');

    await expect(cleaner.deleteAllVersions('private-quarantine', key, intentId)).rejects.toThrow('version-pinned');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not delete when S3 reports a partial delete failure', async () => {
    const send = jest.fn((command: unknown) => Promise.resolve(command instanceof ListObjectVersionsCommand
      ? { Versions: [{ Key: key, VersionId: 'version-a' }] }
      : { Errors: [{ Key: key, VersionId: 'version-a', Code: 'AccessDenied' }] }));
    const cleaner = new S3QuarantinedUploadOrphanCleaner({ send } as unknown as S3Client, 'private-quarantine');

    await expect(cleaner.deleteAllVersions('private-quarantine', key, intentId)).rejects.toThrow('provider deletion');
  });

  it('fails closed when a truncated version listing has no advancing pagination cursor', async () => {
    const send = jest.fn().mockResolvedValue({ IsTruncated: true });
    const cleaner = new S3QuarantinedUploadOrphanCleaner({ send } as unknown as S3Client, 'private-quarantine');

    await expect(cleaner.deleteAllVersions('private-quarantine', key, intentId)).rejects.toThrow('pagination cursor');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('rejects a bucket, key, or intent identity outside the configured quarantine namespace', async () => {
    const send = jest.fn();
    const cleaner = new S3QuarantinedUploadOrphanCleaner({ send } as unknown as S3Client, 'private-quarantine');

    await expect(cleaner.deleteAllVersions('other-bucket', key, intentId)).rejects.toThrow('quarantine identity');
    await expect(cleaner.deleteAllVersions('private-quarantine', `${key}/child`, intentId))
      .rejects.toThrow('quarantine identity');
    await expect(cleaner.deleteAllVersions('private-quarantine', key, '44444444-4444-4444-8444-444444444444'))
      .rejects.toThrow('quarantine identity');
    expect(send).not.toHaveBeenCalled();
  });
});
