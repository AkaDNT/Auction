import { CleanupCancelledListingUploads, type CancelledUploadCleanupStore } from './cleanup-cancelled-listing-uploads';

describe('CleanupCancelledListingUploads', () => {
  const candidate = { intentId: 'intent-1', bucket: 'private-quarantine', key: 'quarantine/u/l/i', leaseOwner: 'lease-1' };

  it('deletes all pinned versions before marking the durable cleanup complete', async () => {
    const order: string[] = [];
    const store: CancelledUploadCleanupStore = {
      claimNext: jest.fn().mockResolvedValue(candidate),
      markCompleted: jest.fn(async () => { order.push('complete'); return true; }),
    };
    const cleaner = { deleteAllVersions: jest.fn(async () => { order.push('delete'); return 2; }) };

    await expect(new CleanupCancelledListingUploads(store, cleaner).execute()).resolves.toEqual({
      kind: 'CLEANED', intentId: candidate.intentId, objectCount: 2,
    });
    expect(order).toEqual(['delete', 'complete']);
    expect(store.markCompleted).toHaveBeenCalledWith(candidate.intentId, candidate.leaseOwner);
  });

  it('leaves the durable candidate incomplete when storage deletion fails', async () => {
    const store: CancelledUploadCleanupStore = {
      claimNext: jest.fn().mockResolvedValue(candidate),
      markCompleted: jest.fn().mockResolvedValue(true),
    };
    const cleaner = { deleteAllVersions: jest.fn().mockRejectedValue(new Error('storage unavailable')) };

    await expect(new CleanupCancelledListingUploads(store, cleaner).execute()).rejects.toThrow('storage unavailable');
    expect(store.markCompleted).not.toHaveBeenCalled();
  });

  it('does not mark completion if the lease was lost during storage work', async () => {
    const store: CancelledUploadCleanupStore = {
      claimNext: jest.fn().mockResolvedValue(candidate),
      markCompleted: jest.fn().mockResolvedValue(false),
    };
    const cleaner = { deleteAllVersions: jest.fn().mockResolvedValue(1) };

    await expect(new CleanupCancelledListingUploads(store, cleaner).execute())
      .rejects.toThrow('lease could not be finalized');
  });
});
