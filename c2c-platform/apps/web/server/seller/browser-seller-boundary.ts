import 'server-only';
import type { NextRequest } from 'next/server';
import { BrowserSessionBoundaryError, browserSessionResponseHeaders, mapInternalStatus,
  readBrowserSessionBoundary, type BrowserSessionBaseBoundary, type BrowserSessionMutationBoundary }
  from '../auth/browser-session-boundary';

export class BrowserSellerBoundaryError extends Error {
  constructor(readonly status: 400 | 401 | 403) { super('Browser seller request is invalid.'); }
}

type BaseBoundary = BrowserSessionBaseBoundary;
type MutationBoundary = BrowserSessionMutationBoundary;

export function readSellerBoundary(request: NextRequest, mutation: false, allowSearch?: boolean): BaseBoundary;
export function readSellerBoundary(request: NextRequest, mutation: true, allowSearch?: false): MutationBoundary;
export function readSellerBoundary(request: NextRequest, mutation: boolean, allowSearch = false): BaseBoundary | MutationBoundary {
  try {
    if (mutation) return readBrowserSessionBoundary(request, true, false);
    return readBrowserSessionBoundary(request, false, allowSearch);
  } catch (error) {
    if (error instanceof BrowserSessionBoundaryError) throw new BrowserSellerBoundaryError(error.status);
    throw error;
  }
}

export { mapInternalStatus };
export const sellerResponseHeaders = browserSessionResponseHeaders;
