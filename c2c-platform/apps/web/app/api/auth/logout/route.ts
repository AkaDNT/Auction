import 'server-only';
import { NextResponse, type NextRequest } from 'next/server';
import { localIdentityConfig } from '../../../../server/auth/local-identity-config';
import { errorResponse } from '../../../../server/auth/http-error-response';
import { readInternalJson } from '../../../../server/auth/read-internal-json';
import { cognitoTokenEndpoint } from '../../../../server/auth/cognito-token-endpoint';
import { createBffRequestContext, logBffFailure, safeErrorType,
  type BffFailureStage } from '../../../../server/auth/bff-failure-log';
export const runtime = 'nodejs';
export async function POST(request: NextRequest): Promise<NextResponse> {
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
    if (url.origin !== origin.origin || url.search || request.headers.get('origin') !== origin.origin ||
        (request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin')) return errorResponse(403, requestId);
    const credential = request.cookies.get('auction-session-local')?.value;
    const csrfToken = request.cookies.get('auction-csrf-local')?.value;
    if (!credential || !/^[A-Za-z0-9_-]{43}$/.test(credential)) return errorResponse(401, requestId);
    if (!csrfToken || !/^[A-Za-z0-9_-]{43}$/.test(csrfToken) || request.headers.get('x-csrf-token') !== csrfToken) return errorResponse(403, requestId);
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return errorResponse(400, requestId);
    let input: unknown;
    try {
      // Use the same bounded UTF-8 JSON reader for untrusted browser input.
      input = await readInternalJson(new Response(request.body, { headers: { 'Content-Type': 'application/json' } }));
    } catch { return errorResponse(400, requestId); }
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 1 ||
        !('scope' in input) || (input.scope !== 'CURRENT' && input.scope !== 'ALL')) return errorResponse(400, requestId);
    const provider = cognitoTokenEndpoint();
    const clientId = process.env.COGNITO_CLIENT_ID ?? '';
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(clientId)) return unavailable();
    const providerLogout = new URL('/logout', provider);
    providerLogout.searchParams.set('client_id', clientId);
    providerLogout.searchParams.set('logout_uri', new URL('/', origin).href);
    stage = 'internal_identity';
    const reply = await fetch(new URL('/internal/identity/logout', internal), {
      method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'x-internal-service-credential': serviceCredential,
        'x-request-id': requestId },
      body: JSON.stringify({ credential, csrfToken, origin: origin.origin, scope: input.scope }),
    });
    if (reply.status !== 202) {
      await reply.body?.cancel();
      return reply.status === 401 || reply.status === 403
        ? errorResponse(reply.status, requestId) : unavailable(reply.status);
    }
    stage = 'internal_response';
    const result = await readInternalJson(reply);
    if (!result || typeof result !== 'object' || Array.isArray(result) || Object.keys(result).length !== 3 ||
        !('operationId' in result) || typeof result.operationId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(result.operationId) ||
        !('localRevoked' in result) || result.localRevoked !== true || !('status' in result) ||
        typeof result.status !== 'string' || !['PENDING', 'IN_PROGRESS', 'REVIEW_REQUIRED', 'COMPLETED'].includes(result.status)) return unavailable();
    const response = NextResponse.json({ localRevoked: true, providerStatus: result.status,
      providerLogoutUrl: providerLogout.href }, { status: 202,
      headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
        'x-request-id': requestId } });
    for (const name of ['auction-session-local', 'auction-csrf-local']) {
      response.cookies.set(name, '', { httpOnly: true, secure: false, sameSite: 'lax', path: '/', maxAge: 0, expires: new Date(0) });
    }
    return response;
  } catch (error) {
    logBffFailure(context, stage, safeErrorType(error));
    return errorResponse(503, requestId);
  }
}
