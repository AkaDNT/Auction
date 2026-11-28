import { resolveListingModerationAccess } from '../../../shared/components/moderation/listing-moderation-access';

describe('listing moderation UI access projection', () => {
  it('requires a privileged session and the current review permission before loading queue data', () => {
    expect(resolveListingModerationAccess({ kind: 'loading' })).toBe('loading');
    expect(resolveListingModerationAccess({ kind: 'anonymous', message: 'sign in' })).toBe('anonymous');
    expect(resolveListingModerationAccess({ kind: 'unavailable', message: 'retry' })).toBe('unavailable');
    expect(resolveListingModerationAccess({ kind: 'authenticated', emailVerified: true,
      sessionKind: 'USER', permissions: ['listing.review'] })).toBe('step_up_required');
    expect(resolveListingModerationAccess({ kind: 'authenticated', emailVerified: true,
      sessionKind: 'PRIVILEGED', permissions: [] })).toBe('forbidden');
    expect(resolveListingModerationAccess({ kind: 'authenticated', emailVerified: true,
      sessionKind: 'PRIVILEGED', permissions: ['listing.review'] })).toBe('ready');
  });
});
