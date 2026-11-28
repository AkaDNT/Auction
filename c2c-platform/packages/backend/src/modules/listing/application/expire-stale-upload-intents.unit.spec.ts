import {
  ExpireStaleUploadIntents,
  type StaleUploadIntentCandidate,
  type StaleUploadIntentExpiryStore,
  type UploadObjectExistenceChecker,
} from './expire-stale-upload-intents';

describe('ExpireStaleUploadIntents', () => {
  const candidate: StaleUploadIntentCandidate = {
    intentId: '9f7b0dca-6fc2-4dfd-97a6-1ebcf61708a6',
    bucket: 'quarantine-fixture',
    key: 'quarantine/intent',
    state: 'RESERVED',
  };

  function dependencies(existence: 'PRESENT' | 'MISSING' | 'UNKNOWN') {
    const store: StaleUploadIntentExpiryStore = {
      findDueBatch: jest.fn().mockResolvedValue([candidate]),
      expireIfStillDue: jest.fn().mockResolvedValue(true),
      markReconciliationPendingIfStillDue: jest.fn().mockResolvedValue(true),
    };
    const storage: UploadObjectExistenceChecker = {
      checkCurrentObject: jest.fn().mockResolvedValue(existence),
    };
    return { store, storage, useCase: new ExpireStaleUploadIntents(store, storage) };
  }

  it('expires only after storage confirms that the object is missing', async () => {
    const { store, storage, useCase } = dependencies('MISSING');

    await expect(useCase.execute()).resolves.toEqual({ expiredCount: 1, pendingCount: 0,
      unknownCount: 0, deferredCount: 0, deferredErrorTypes: [], nextCursor: null });
    expect(store.findDueBatch).toHaveBeenCalledWith(50, null);
    expect(storage.checkCurrentObject).toHaveBeenCalledWith({ bucket: candidate.bucket, key: candidate.key });
    expect(store.expireIfStillDue).toHaveBeenCalledWith(candidate.intentId);
    expect(store.markReconciliationPendingIfStillDue).not.toHaveBeenCalled();
  });

  it.each(['PRESENT', 'UNKNOWN'] as const)(
    'preserves reservation and moves it to reconciliation when storage says %s',
    async existence => {
      const { store, useCase } = dependencies(existence);

      await expect(useCase.execute()).resolves.toEqual({ expiredCount: 0, pendingCount: 1,
        unknownCount: existence === 'UNKNOWN' ? 1 : 0, deferredCount: 0, deferredErrorTypes: [], nextCursor: null });
      expect(store.expireIfStillDue).not.toHaveBeenCalled();
      expect(store.markReconciliationPendingIfStillDue).toHaveBeenCalledWith(candidate.intentId);
    },
  );

  it('preserves reservation when storage is unavailable and retries it later', async () => {
    const { store, storage, useCase } = dependencies('MISSING');
    jest.mocked(storage.checkCurrentObject).mockRejectedValue(new Error('storage unavailable'));

    await expect(useCase.execute()).resolves.toEqual({ expiredCount: 0, pendingCount: 0,
      unknownCount: 0, deferredCount: 1, deferredErrorTypes: ['Error'], nextCursor: null });
    expect(store.expireIfStillDue).not.toHaveBeenCalled();
    expect(store.markReconciliationPendingIfStillDue).not.toHaveBeenCalled();
  });

  it('rejects invalid batch size before querying storage or database', async () => {
    const { store, storage, useCase } = dependencies('MISSING');

    await expect(useCase.execute(0)).rejects.toThrow(RangeError);
    expect(store.findDueBatch).not.toHaveBeenCalled();
    expect(storage.checkCurrentObject).not.toHaveBeenCalled();
  });

  it('advances a cursor when a full reconciliation page is returned', async () => {
    const first = { ...candidate, intentId: '00000000-0000-4000-8000-000000000001' };
    const second = { ...candidate, intentId: '00000000-0000-4000-8000-000000000002' };
    const store: StaleUploadIntentExpiryStore = {
      findDueBatch: jest.fn().mockResolvedValue([first, second]),
      expireIfStillDue: jest.fn().mockResolvedValue(false),
      markReconciliationPendingIfStillDue: jest.fn().mockResolvedValue(false),
    };
    const storage: UploadObjectExistenceChecker = { checkCurrentObject: jest.fn().mockResolvedValue('PRESENT') };
    const useCase = new ExpireStaleUploadIntents(store, storage);
    const execute = useCase.execute.bind(useCase) as unknown as (limit: number, afterIntentId: string | null) =>
      Promise<{ nextCursor: string | null }>;

    const result = await execute(2, null);

    expect(store.findDueBatch).toHaveBeenCalledWith(2, null);
    expect(result.nextCursor).toBe(second.intentId);
  });
});
