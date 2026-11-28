import {
  CleanupListingMediaAssets,
  type ListingMediaCleanupStore,
  type ListingMediaObjectDeleter,
} from './cleanup-listing-media-assets';

describe('CleanupListingMediaAssets', () => {
  const inventory = {
    assetId: 'e9abf9e0-a1e5-4a3d-9be9-e68894088512',
    objects: [
      { bucket: 'private-quarantine', key: 'source/object', versionId: 'source-version' },
      { bucket: 'private-processed', key: 'variant/thumb.webp', versionId: 'variant-version' },
    ],
  };

  function fixture() {
    const store: jest.Mocked<ListingMediaCleanupStore> = {
      claimNext: jest.fn().mockResolvedValue(inventory),
      markDeleted: jest.fn().mockResolvedValue(true),
    };
    const deleter: jest.Mocked<ListingMediaObjectDeleter> = { deleteVersion: jest.fn().mockResolvedValue(undefined) };
    return { store, deleter, cleanup: new CleanupListingMediaAssets(store, deleter) };
  }

  it('deletes every pinned version before marking the tombstone complete', async () => {
    const { store, deleter, cleanup } = fixture();

    await expect(cleanup.execute()).resolves.toEqual({ kind: 'DELETED', assetId: inventory.assetId, objectCount: 2 });

    expect(deleter.deleteVersion.mock.calls).toEqual(inventory.objects.map(object => [object, undefined]));
    expect(store.markDeleted).toHaveBeenCalledWith(inventory.assetId);
  });

  it('leaves the committed tombstone for retry when any exact-version delete fails', async () => {
    const { store, deleter, cleanup } = fixture();
    deleter.deleteVersion.mockRejectedValueOnce(new Error('provider unavailable'));

    await expect(cleanup.execute()).rejects.toThrow('provider unavailable');
    expect(store.markDeleted).not.toHaveBeenCalled();
  });

  it('does not mark deleted when storage deletion is aborted between objects', async () => {
    const { store, deleter, cleanup } = fixture();
    const abort = new AbortController();
    deleter.deleteVersion.mockImplementationOnce(async () => abort.abort());

    await expect(cleanup.execute(abort.signal)).rejects.toThrow('aborted');
    expect(deleter.deleteVersion).toHaveBeenCalledTimes(1);
    expect(store.markDeleted).not.toHaveBeenCalled();
  });

  it('fails closed on an empty inventory and does not finalize a missing tombstone', async () => {
    const { store, deleter, cleanup } = fixture();
    store.claimNext.mockResolvedValueOnce({ assetId: inventory.assetId, objects: [] });
    await expect(cleanup.execute()).rejects.toThrow('inventory');
    expect(store.markDeleted).not.toHaveBeenCalled();

    store.claimNext.mockResolvedValueOnce(null);
    await expect(cleanup.execute()).resolves.toEqual({ kind: 'NO_WORK' });
    expect(deleter.deleteVersion).not.toHaveBeenCalled();
  });
});
