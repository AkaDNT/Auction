import { canSubmitListingForReview, type UploadStatus } from '../../../../shared/components/seller-listing-editor-contract';

const selected: UploadStatus = { intentId: 'upload-1', state: 'READY', expiresAt: '2026-11-21T00:00:00.000Z',
  assetId: 'asset-1', position: 0 };

describe('seller listing submit button eligibility', () => {
  it('enables submission only for the current editable version with one to eight selected READY assets and no active intent', () => {
    expect(canSubmitListingForReview('DRAFT', '2', '2', ['asset-1'], [selected])).toBe(true);
    expect(canSubmitListingForReview('REJECTED', '3', '3', ['asset-1'], [selected])).toBe(true);
    expect(canSubmitListingForReview('APPROVED', '2', '2', ['asset-1'], [selected])).toBe(false);
    expect(canSubmitListingForReview('DRAFT', '2', '1', ['asset-1'], [selected])).toBe(false);
    expect(canSubmitListingForReview('DRAFT', '2', '2', [], [selected])).toBe(false);
    expect(canSubmitListingForReview('DRAFT', '2', '2', ['asset-2'], [selected])).toBe(false);
    expect(canSubmitListingForReview('DRAFT', '2', '2', ['asset-1'], [selected,
      { ...selected, intentId: 'upload-2', state: 'PROCESSING', assetId: null, position: null }])).toBe(false);
    expect(canSubmitListingForReview('DRAFT', '2', '2', Array(9).fill('asset-1'), [selected])).toBe(false);
  });
});
