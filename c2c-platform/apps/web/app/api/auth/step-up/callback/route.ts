import 'server-only';
import { NextResponse, type NextRequest } from 'next/server';
import { localIdentityConfig } from '../../../../../server/auth/local-identity-config';
import { readInternalJson } from '../../../../../server/auth/read-internal-json';
import { errorResponse } from '../../../../../server/auth/http-error-response';
import { createBffRequestContext, logBffFailure, safeErrorType,
  type BffFailureStage } from '../../../../../server/auth/bff-failure-log';
export const runtime = 'nodejs';
export async function GET(request: NextRequest): Promise<NextResponse> {
  const context = createBffRequestContext();
  const { requestId } = context;
  let stage: BffFailureStage = 'configuration';
  const unavailable = (upstreamStatus?: number) => {
    logBffFailure(context, stage, upstreamStatus === undefined ? 'RequestFailure' : 'UpstreamHttpError', upstreamStatus);
    return errorResponse(503, requestId);
  };
  let attemptCookie: string | undefined;
  const clearAttempt = (response: NextResponse) => {
    if (attemptCookie) response.cookies.set(attemptCookie, '', {
      httpOnly: true, secure: false, sameSite: 'lax', path: '/api/auth/step-up/callback', maxAge: 0,
    });
    return response;
  };
  try {
    const { origin, internal, credential: serviceCredential } = localIdentityConfig();
    const url = new URL(request.url);
    if (url.origin !== origin.origin || url.pathname !== '/api/auth/step-up/callback') return errorResponse(401, requestId);
    const state = url.searchParams.get('state');
    const code = url.searchParams.get('code');
    if (!state || !/^[A-Za-z0-9_-]{43}$/.test(state) || !code || code.length > 8192 ||
      url.searchParams.getAll('state').length !== 1 || url.searchParams.getAll('code').length !== 1 ||
      [...url.searchParams.keys()].some(key => key !== 'state' && key !== 'code')) return errorResponse(401, requestId);
    attemptCookie = `auction-step-up-local-${state}`;
    const binding = request.cookies.get(attemptCookie)?.value;
    const credential = request.cookies.get('auction-session-local')?.value;
    if (!binding || !credential || !/^[A-Za-z0-9_-]{43}$/.test(binding) || !/^[A-Za-z0-9_-]{43}$/.test(credential)) return clearAttempt(errorResponse(401, requestId));
    stage = 'internal_identity';
    const reply = await fetch(new URL('/internal/identity/step-up/callback', internal), {
      method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'x-internal-service-credential': serviceCredential,
        'x-request-id': requestId },
      body: JSON.stringify({ state, binding, credential, code }),
    });
    if (reply.status !== 201) {
      await reply.body?.cancel();
      return clearAttempt(reply.status === 401 || reply.status === 403
        ? errorResponse(reply.status, requestId) : unavailable(reply.status));
    }
    stage = 'internal_response';
    const data = await readInternalJson(reply);
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 3 ||
      !('credential' in data) || typeof data.credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(data.credential) ||
      !('csrfToken' in data) || typeof data.csrfToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(data.csrfToken) ||
      !('absoluteExpiresAt' in data) || typeof data.absoluteExpiresAt !== 'string') return clearAttempt(unavailable());
    const expires = new Date(data.absoluteExpiresAt);
    if (!Number.isFinite(expires.getTime()) || expires.toISOString() !== data.absoluteExpiresAt) return clearAttempt(unavailable());
    const response = NextResponse.redirect(new URL('/', origin), 303);
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('Referrer-Policy', 'no-referrer');
    response.headers.set('x-request-id', requestId);
    for (const [name, value] of [['auction-session-local', data.credential], ['auction-csrf-local', data.csrfToken]]) {
      response.cookies.set(name, value, { httpOnly: true, secure: false, sameSite: 'lax', path: '/', expires });
    }
    return clearAttempt(response);
  } catch (error) {
    logBffFailure(context, stage, safeErrorType(error));
    return clearAttempt(errorResponse(503, requestId));
  }
}
