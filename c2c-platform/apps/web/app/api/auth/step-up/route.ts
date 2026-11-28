import 'server-only';
import { NextResponse, type NextRequest } from 'next/server';
import { randomBytes } from 'node:crypto';
import { localIdentityConfig } from '../../../../server/auth/local-identity-config';
import { readInternalJson } from '../../../../server/auth/read-internal-json';
import { errorResponse } from '../../../../server/auth/http-error-response';
import { cognitoTokenEndpoint } from '../../../../server/auth/cognito-token-endpoint';
import { createBffRequestContext, logBffFailure, safeErrorType,
  type BffFailureStage } from '../../../../server/auth/bff-failure-log';
export const runtime = 'nodejs';

async function hasRequestBody(request: NextRequest): Promise<boolean> {
  if (request.body === null) return false;
  const reader = request.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return false;
      if (value.byteLength > 0) return true;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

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
    if (await hasRequestBody(request)) return errorResponse(400, requestId);
    const provider = cognitoTokenEndpoint();
    const binding = randomBytes(32).toString('base64url');
    stage = 'internal_identity';
    const reply = await fetch(new URL('/internal/identity/step-up/attempts', internal), {
      method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'x-internal-service-credential': serviceCredential,
        'x-request-id': requestId },
      body: JSON.stringify({ credential, csrfToken, origin: origin.origin, binding }),
    });
    if (reply.status !== 201) {
      await reply.body?.cancel();
      return reply.status === 401 || reply.status === 403
        ? errorResponse(reply.status, requestId) : unavailable(reply.status);
    }
    stage = 'internal_response';
    const data = await readInternalJson(reply);
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 2 ||
      !('state' in data) || typeof data.state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(data.state) ||
      !('authorizationUrl' in data) || typeof data.authorizationUrl !== 'string' || data.authorizationUrl.length > 8192) return unavailable();
    const destination = new URL(data.authorizationUrl);
    if (destination.origin !== provider.origin || destination.pathname !== '/oauth2/authorize' ||
      destination.username || destination.password || destination.hash || destination.searchParams.get('state') !== data.state ||
      destination.searchParams.get('redirect_uri') !== new URL('/api/auth/step-up/callback', origin).href) return unavailable();
    const wantsJson = request.headers.get('accept')?.split(',')
      .some(value => value.trim().split(';')[0] === 'application/json') ?? false;
    const response = wantsJson
      ? NextResponse.json({ authorizationUrl: destination.href }, { status: 200 })
      : NextResponse.redirect(destination, 303);
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('Referrer-Policy', 'no-referrer');
    response.headers.set('x-request-id', requestId);
    response.cookies.set(`auction-step-up-local-${data.state}`, binding, {
      httpOnly: true, secure: false, sameSite: 'lax', path: '/api/auth/step-up/callback', maxAge: 300,
    });
    return response;
  } catch (error) {
    logBffFailure(context, stage, safeErrorType(error));
    return errorResponse(503, requestId);
  }
}
