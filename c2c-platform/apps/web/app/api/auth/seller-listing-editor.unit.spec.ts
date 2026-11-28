import {
  contentTypeFor,
  describeUploadState,
  isUploadInProgress,
  MAX_LISTING_IMAGE_BYTES,
  putListingMediaAndRefresh,
  parseListingReviewHistory,
  sha256Hex,
  validateUploadFile,
} from '../../../shared/components/seller-listing-editor-contract';

describe('seller listing editor upload contract', () => {
  it('parses only the exact owner review history projection', () => {
    const listingId = '00000000-0000-4000-8000-000000000001';
    expect(parseListingReviewHistory({ listingId, items: [{ listingVersion: '2', decision: 'REJECTED',
      reason: 'Please clarify the listing title', decidedAt: '2026-11-21T12:30:00.000Z' }] }, listingId)).toEqual({
      listingId, items: [{ listingVersion: '2', decision: 'REJECTED',
        reason: 'Please clarify the listing title', decidedAt: '2026-11-21T12:30:00.000Z' }],
    });
    expect(parseListingReviewHistory({ listingId, items: [], reviewerEmail: 'private@example.test' }, listingId)).toBeNull();
    expect(parseListingReviewHistory({ listingId, items: [{ listingVersion: '2', decision: 'REJECTED',
      reason: 'too short', decidedAt: 'invalid' }] }, listingId)).toBeNull();
  });

  it('keeps server processing states distinct from client upload completion', () => {
    expect(isUploadInProgress('UPLOAD_PENDING')).toBe(true);
    expect(isUploadInProgress('VERIFYING_UPLOAD')).toBe(true);
    expect(isUploadInProgress('PROCESSING')).toBe(true);
    expect(isUploadInProgress('READY')).toBe(false);
    expect(describeUploadState('PROCESSING')).toContain('Máy chủ');
  });

  it('accepts only supported image types within the server byte limit', () => {
    const valid = new File([new Uint8Array(2)], 'photo.png', { type: 'image/png' });
    const unsupported = new File([new Uint8Array(2)], 'photo.gif', { type: 'image/gif' });
    const tooLarge = new File([new Uint8Array(MAX_LISTING_IMAGE_BYTES + 1)], 'photo.png', { type: 'image/png' });
    expect(contentTypeFor(valid)).toBe('image/png');
    expect(validateUploadFile(valid)).toBeNull();
    expect(validateUploadFile(unsupported)).toContain('JPEG');
    expect(validateUploadFile(tooLarge)).toContain('8 MiB');
  });

  it('computes the lowercase SHA-256 hex digest expected by the reservation API', async () => {
    const file = new Blob(['abc']);
    await expect(sha256Hex(file)).resolves.toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('re-reads authoritative upload state when a replayed capability returns 412', async () => {
    const refresh = jest.fn().mockResolvedValue({
      listingId: 'listing-1',
      version: '1',
      manifestRevision: '1',
      uploads: [{
        intentId: 'intent-1',
        state: 'VERIFYING_UPLOAD',
        expiresAt: '2026-11-22T00:00:00.000Z',
        assetId: null,
        position: null,
      }],
    });

    await expect(
      putListingMediaAndRefresh(async () => ({ ok: false, status: 412 }), refresh, 'intent-1'),
    ).resolves.toBeUndefined();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('confirms the same intent in server state after a successful PUT', async () => {
    const refresh = jest.fn().mockResolvedValue({
      listingId: 'listing-1',
      version: '1',
      manifestRevision: '1',
      uploads: [{
        intentId: 'intent-1',
        state: 'UPLOAD_PENDING',
        expiresAt: '2026-11-22T00:00:00.000Z',
        assetId: null,
        position: null,
      }],
    });

    await expect(
      putListingMediaAndRefresh(async () => ({ ok: true, status: 200 }), refresh, 'intent-1'),
    ).resolves.toBeUndefined();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('does not treat a 412 as recovered when the server snapshot lacks the same intent', async () => {
    const refresh = jest.fn().mockResolvedValue({
      listingId: 'listing-1',
      version: '1',
      manifestRevision: '1',
      uploads: [{
        intentId: 'different-intent',
        state: 'VERIFYING_UPLOAD',
        expiresAt: '2026-11-22T00:00:00.000Z',
        assetId: null,
        position: null,
      }],
    });

    await expect(
      putListingMediaAndRefresh(async () => ({ ok: false, status: 412 }), refresh, 'intent-1'),
    ).rejects.toThrow('SERVICE_UNAVAILABLE');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('does not refresh after a non-replay PUT failure', async () => {
    const refresh = jest.fn();

    await expect(
      putListingMediaAndRefresh(async () => ({ ok: false, status: 503 }), refresh, 'intent-1'),
    ).rejects.toThrow('SERVICE_UNAVAILABLE');
    expect(refresh).not.toHaveBeenCalled();
  });
});
