import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';

import { S3VersionedMediaObjectDeleter } from './s3-versioned-media-object-deleter';

describe('S3VersionedMediaObjectDeleter SDK contract', () => {
  it('permanently targets the recorded exact version and propagates the cancellation signal', async () => {
    const send = jest.fn().mockResolvedValue({});
    const abort = new AbortController();
    const deleter = new S3VersionedMediaObjectDeleter({ send } as unknown as S3Client);
    const object = { bucket: 'private-media', key: 'processed/asset/display.webp', versionId: 'version-17' };

    await deleter.deleteVersion(object, abort.signal);

    const command = send.mock.calls[0][0] as DeleteObjectCommand;
    expect(command).toBeInstanceOf(DeleteObjectCommand);
    expect(command.input).toEqual({ Bucket: object.bucket, Key: object.key, VersionId: object.versionId });
    expect(send.mock.calls[0][1]).toEqual({ abortSignal: abort.signal });
  });

  it('fails closed for unversioned or invalid identities without calling S3', async () => {
    const send = jest.fn();
    const deleter = new S3VersionedMediaObjectDeleter({ send } as unknown as S3Client);

    await expect(deleter.deleteVersion({ bucket: 'private-media', key: 'key', versionId: 'null' }))
      .rejects.toThrow('version-pinned');
    await expect(deleter.deleteVersion({ bucket: 'private-media', key: '', versionId: 'version-17' }))
      .rejects.toThrow('version-pinned');
    expect(send).not.toHaveBeenCalled();
  });
});
