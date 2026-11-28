import { SuspendListing } from './suspend-listing';
import type { ListingSuspensionStore } from './listing-suspension';

describe('SuspendListing', () => {
  it('hashes the normalized command and delegates to its application-owned port', async () => {
    const suspend = jest.fn().mockResolvedValue({ listingId: '00000000-0000-4000-8000-000000000001',
      status: 'SUSPENDED', version: '2', auctionHandoff: 'PENDING' });
    const useCase = new SuspendListing({ suspend } as unknown as ListingSuspensionStore);
    const input = {
      credential: 'credential', csrfToken: 'csrf', origin: 'http://localhost:3000',
      idempotencyKey: '00000000-0000-4000-8000-000000000002',
      listingId: '00000000-0000-4000-8000-000000000001',
      command: { testData: true, reason: '  Safety review is required  ' },
    };
    await useCase.execute(input);
    expect(suspend).toHaveBeenCalledWith(expect.objectContaining({
      ...input,
      command: { testData: true, reason: 'Safety review is required' },
      requestHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    }));
  });
});
