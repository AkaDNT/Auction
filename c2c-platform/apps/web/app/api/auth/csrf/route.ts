import 'server-only';
import { NextResponse, type NextRequest } from 'next/server';
import { localIdentityConfig } from '../../../../server/auth/local-identity-config';
import { errorResponse } from '../../../../server/auth/http-error-response';
import { readInternalJson } from '../../../../server/auth/read-internal-json';
import { createBffRequestContext, logBffFailure, safeErrorType,
  type BffFailureStage } from '../../../../server/auth/bff-failure-log';
export const runtime = 'nodejs';
export async function GET(request: NextRequest): Promise<NextResponse> {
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
    if (url.origin !== origin.origin || url.search ||
        (request.headers.has('origin') && request.headers.get('origin') !== origin.origin) ||
        (request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin')) {
      return errorResponse(403, requestId);
    }
    const credential = request.cookies.get('auction-session-local')?.value;
    const csrfToken = request.cookies.get('auction-csrf-local')?.value;
    if (!credential || !/^[A-Za-z0-9_-]{43}$/.test(credential)) return errorResponse(401, requestId);
    if (!csrfToken || !/^[A-Za-z0-9_-]{43}$/.test(csrfToken)) return errorResponse(403, requestId);
    stage = 'internal_identity';
    const reply = await fetch(new URL('/internal/identity/session/csrf', internal), {
      method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'x-internal-service-credential': serviceCredential,
        'x-request-id': requestId },
      body: JSON.stringify({ credential, csrfToken, origin: origin.origin }),
    });
    if (reply.status !== 200) {
      await reply.body?.cancel();
      return reply.status === 401 || reply.status === 403
        ? errorResponse(reply.status, requestId) : unavailable(reply.status);
    }
    stage = 'internal_response';
    const result = await readInternalJson(reply);
    if (!result || typeof result !== 'object' || Object.keys(result).length !== 1 ||
        !('valid' in result) || result.valid !== true) return unavailable();
    return NextResponse.json({ csrfToken }, { headers: { 'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'x-request-id': requestId } });
  } catch (error) {
    logBffFailure(context, stage, safeErrorType(error));
    return errorResponse(503, requestId);
  }
}
