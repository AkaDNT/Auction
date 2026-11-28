import 'server-only';
import type { NextRequest } from 'next/server';
import { localIdentityConfig } from './local-identity-config';

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class BrowserSessionBoundaryError extends Error {
  constructor(readonly status: 400 | 401 | 403) { super('Browser session request is invalid.'); }
}

export type BrowserSessionBaseBoundary = ReturnType<typeof localIdentityConfig> & { sessionCredential: string };
export type BrowserSessionMutationBoundary = BrowserSessionBaseBoundary & { csrfToken: string; idempotencyKey: string };

export function readBrowserSessionBoundary(request: NextRequest, mutation: false, allowSearch?: boolean): BrowserSessionBaseBoundary;
export function readBrowserSessionBoundary(request: NextRequest, mutation: true, allowSearch?: false): BrowserSessionMutationBoundary;
export function readBrowserSessionBoundary(request: NextRequest, mutation: boolean, allowSearch = false): BrowserSessionBaseBoundary | BrowserSessionMutationBoundary {
  const config = localIdentityConfig();
  const url = new URL(request.url);
  if (url.origin !== config.origin.origin || (url.search && !allowSearch) ||
      (request.headers.has('origin') && request.headers.get('origin') !== config.origin.origin) ||
      (request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin')) {
    throw new BrowserSessionBoundaryError(403);
  }
  const credential = request.cookies.get('auction-session-local')?.value;
  if (!credential || !TOKEN.test(credential)) throw new BrowserSessionBoundaryError(401);
  if (!mutation) return { ...config, sessionCredential: credential };
  const csrfToken = request.cookies.get('auction-csrf-local')?.value;
  if (request.headers.get('origin') !== config.origin.origin || !csrfToken || !TOKEN.test(csrfToken) ||
      request.headers.get('x-csrf-token') !== csrfToken) throw new BrowserSessionBoundaryError(403);
  const idempotencyKey = request.headers.get('idempotency-key');
  if (!idempotencyKey || !UUID.test(idempotencyKey)) throw new BrowserSessionBoundaryError(400);
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new BrowserSessionBoundaryError(400);
  }
  return { ...config, sessionCredential: credential, csrfToken, idempotencyKey };
}

export function mapInternalStatus(status: number): 400 | 401 | 403 | 404 | 409 | 503 {
  return status === 400 || status === 401 || status === 403 || status === 404 || status === 409 ? status : 503;
}

export const browserSessionResponseHeaders = {
  'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
};
