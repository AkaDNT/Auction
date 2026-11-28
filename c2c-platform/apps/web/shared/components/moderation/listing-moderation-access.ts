import type { AuthPanelState } from '../auth/auth-panel-state';

export type ListingModerationAccess = 'loading' | 'anonymous' | 'unavailable' |
  'step_up_required' | 'forbidden' | 'ready';

export function resolveListingModerationAccess(state: AuthPanelState): ListingModerationAccess {
  if (state.kind !== 'authenticated') return state.kind;
  if (!state.permissions.includes('listing.review')) return 'forbidden';
  return state.sessionKind === 'PRIVILEGED' ? 'ready' : 'step_up_required';
}
