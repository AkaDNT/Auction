import 'server-only';
import { NextResponse,type NextRequest } from 'next/server';
import { errorResponse } from './http-error-response';
import { localIdentityConfig } from './local-identity-config';
import { createBffRequestContext, logBffFailure, safeErrorType,
  type BffFailureStage } from './bff-failure-log';

export async function forwardSessionActivity(
  request: NextRequest,
  source: 'USER_ACTION' | 'CONTINUE',
): Promise<NextResponse> {
  const context = createBffRequestContext();
  const { requestId } = context;
  let stage: BffFailureStage = 'configuration';
  const unavailable = (upstreamStatus?: number) => {
    logBffFailure(context, stage, upstreamStatus === undefined ? 'RequestFailure' : 'UpstreamHttpError', upstreamStatus);
    return errorResponse(503, requestId);
  };
  try {
    const { origin, internal, credential: serviceCredential } = localIdentityConfig();
    const url = new URL(request.url);
    if (url.origin !== origin.origin || url.search || request.body !== null || request.headers.get('origin') !== origin.origin ||
      (request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin')) return errorResponse(403, requestId);
    const credential = request.cookies.get('auction-session-local')?.value;
    const csrfToken = request.cookies.get('auction-csrf-local')?.value;
    if (!credential || !/^[A-Za-z0-9_-]{43}$/.test(credential)) return errorResponse(401, requestId);
    if (!csrfToken || !/^[A-Za-z0-9_-]{43}$/.test(csrfToken) || request.headers.get('x-csrf-token') !== csrfToken) return errorResponse(403, requestId);
    stage = 'internal_identity';
    const reply = await fetch(new URL('/internal/identity/session/activity', internal), {
      method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'x-internal-service-credential': serviceCredential,
        'x-request-id': requestId },
      body: JSON.stringify({ credential, csrfToken, origin: origin.origin, source }),
    });
    if (reply.status !== 204) {
      await reply.body?.cancel();
      return reply.status === 400 || reply.status === 401 || reply.status === 403
        ? errorResponse(reply.status, requestId) : unavailable(reply.status);
    }
    await reply.body?.cancel();
    return new NextResponse(null, { status: 204, headers: {
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'x-request-id': requestId,
    } });
  } catch (error) {
    logBffFailure(context, stage, safeErrorType(error));
    return errorResponse(503, requestId);
  }
}
