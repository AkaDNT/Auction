import 'server-only';
import { type NextRequest, NextResponse } from 'next/server';
import { errorResponse } from '../../../../server/auth/http-error-response';
import { localIdentityConfig } from '../../../../server/auth/local-identity-config';
import { readInternalJson } from '../../../../server/auth/read-internal-json';
import { createBffRequestContext, logBffFailure, safeErrorType } from '../../../../server/auth/bff-failure-log';

export const runtime = 'nodejs';
export async function GET(request: NextRequest): Promise<NextResponse> {
  const context = createBffRequestContext();
  const { requestId } = context;
  let stage: 'configuration' | 'internal_identity' | 'internal_response' = 'configuration';
  let attemptCookie: string | undefined;
  const clearAttempt = (response: NextResponse) => {
    if (attemptCookie) response.cookies.set(attemptCookie, '', {
      httpOnly: true, secure: false, sameSite: 'lax', path: '/api/auth/callback', maxAge: 0,
    });
    return response;
  };
  try {
    const { origin, internal, credential } = localIdentityConfig();
    const url = new URL(request.url);
    if (url.origin !== origin.origin || url.pathname !== '/api/auth/callback') return errorResponse(401, requestId);
    const state = url.searchParams.get('state');
    const code = url.searchParams.get('code');
    if (!state || !/^[A-Za-z0-9_-]{43}$/.test(state) || !code || code.length > 8192 ||
        url.searchParams.getAll('state').length !== 1 || url.searchParams.getAll('code').length !== 1 ||
        [...url.searchParams.keys()].some(key => key !== 'state' && key !== 'code')) return errorResponse(401, requestId);
    attemptCookie = `auction-login-local-${state}`;
    const binding = request.cookies.get(attemptCookie)?.value;
    if (!binding || !/^[A-Za-z0-9_-]{43}$/.test(binding)) return clearAttempt(errorResponse(401, requestId));
    stage = 'internal_identity';
    const reply = await fetch(new URL('/internal/identity/callback', internal), {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'x-internal-service-credential': credential, 'x-request-id': requestId },
      body: JSON.stringify({ state, binding, code }),
    });
    if (reply.status !== 201) {
      await reply.body?.cancel();
      if (reply.status !== 401 && reply.status !== 403) logBffFailure(context, stage, 'UpstreamHttpError', reply.status);
      return clearAttempt(errorResponse(reply.status === 401 || reply.status === 403 ? reply.status : 503, requestId));
    }
    stage = 'internal_response';
    const data = await readInternalJson(reply);
    if (!data || typeof data !== 'object' || Object.keys(data).length !== 3 ||
        !('credential' in data) || typeof data.credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(data.credential) ||
        !('csrfToken' in data) || typeof data.csrfToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(data.csrfToken) ||
        !('absoluteExpiresAt' in data) || typeof data.absoluteExpiresAt !== 'string') {
      logBffFailure(context, stage, 'InvalidInternalResponse');
      return clearAttempt(errorResponse(503, requestId));
    }
    const expires = new Date(data.absoluteExpiresAt);
    if (!Number.isFinite(expires.getTime()) || expires.toISOString() !== data.absoluteExpiresAt) {
      logBffFailure(context, stage, 'InvalidInternalResponse');
      return clearAttempt(errorResponse(503, requestId));
    }
    const response = NextResponse.redirect(new URL('/', origin), 303);
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('Referrer-Policy', 'no-referrer');
    response.headers.set('x-request-id', requestId);
    const policy = { httpOnly: true, secure: false, sameSite: 'lax' as const, path: '/', expires };
    response.cookies.set('auction-session-local', data.credential, policy);
    response.cookies.set('auction-csrf-local', data.csrfToken, policy);
    return clearAttempt(response);
  } catch (error) {
    logBffFailure(context, stage, safeErrorType(error));
    return clearAttempt(errorResponse(503, requestId));
  }
}
