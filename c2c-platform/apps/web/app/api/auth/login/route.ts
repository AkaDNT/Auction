import 'server-only';
import { NextResponse } from 'next/server';
import { randomBytes } from 'node:crypto';
import { errorResponse } from '../../../../server/auth/http-error-response';
import { localIdentityConfig } from '../../../../server/auth/local-identity-config';
import { readInternalJson } from '../../../../server/auth/read-internal-json';
import { cognitoTokenEndpoint } from '../../../../server/auth/cognito-token-endpoint';
import { createBffRequestContext, logBffFailure, safeErrorType,
  type BffFailureStage } from '../../../../server/auth/bff-failure-log';

export const runtime = 'nodejs';
export async function POST(request: Request): Promise<NextResponse> {
  const context = createBffRequestContext();
  const { requestId } = context;
  let stage: BffFailureStage = 'configuration';
  const unavailable = (upstreamStatus?: number) => {
    logBffFailure(context, stage, upstreamStatus === undefined ? 'RequestFailure' : 'UpstreamHttpError', upstreamStatus);
    return errorResponse(503, requestId);
  };
  try {
    const { origin, internal, credential } = localIdentityConfig();
    const provider = cognitoTokenEndpoint();
    if (request.headers.get('origin') !== origin.origin || new URL(request.url).origin !== origin.origin) {
      return errorResponse(403, requestId);
    }
    const binding = randomBytes(32).toString('base64url');
    stage = 'internal_identity';
    const reply = await fetch(new URL('/internal/identity/login-attempts', internal), {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'x-internal-service-credential': credential, 'x-request-id': requestId },
      body: JSON.stringify({ binding }),
    });
    if (reply.status !== 201) { await reply.body?.cancel(); return unavailable(reply.status); }
    stage = 'internal_response';
    const data = await readInternalJson(reply);
    if (!data || typeof data !== 'object' || !('state' in data) || !('authorizationUrl' in data) ||
        typeof data.state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(data.state) ||
        typeof data.authorizationUrl !== 'string' || data.authorizationUrl.length > 8192) return unavailable();
    const destination = new URL(data.authorizationUrl);
    if (destination.origin !== provider.origin || destination.pathname !== '/oauth2/authorize' ||
        destination.username || destination.password || destination.hash ||
        destination.searchParams.get('state') !== data.state) return unavailable();
    const response = NextResponse.redirect(destination, 303);
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('Referrer-Policy', 'no-referrer');
    response.headers.set('x-request-id', requestId);
    response.cookies.set(`auction-login-local-${data.state}`, binding, {
      httpOnly: true, secure: false, sameSite: 'lax', path: '/api/auth/callback', maxAge: 300,
    });
    return response;
  } catch (error) {
    logBffFailure(context, stage, safeErrorType(error));
    return errorResponse(503, requestId);
  }
}
