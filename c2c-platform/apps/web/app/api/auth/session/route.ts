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
    if (!credential || !/^[A-Za-z0-9_-]{43}$/.test(credential)) return errorResponse(401, requestId);
    stage = 'internal_identity';
    const reply = await fetch(new URL('/internal/identity/session', internal), {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'x-internal-service-credential': serviceCredential,
        'x-request-id': requestId },
      body: JSON.stringify({ credential }),
    });
    if (reply.status !== 200) {
      await reply.body?.cancel();
      // Do not destroy browser state on ambiguous service-authentication or provider failures.
      return reply.status === 401 || reply.status === 403
        ? errorResponse(reply.status, requestId) : unavailable(reply.status);
    }
    stage = 'internal_response';
    const value = await readInternalJson(reply);
    if (!value || typeof value !== 'object') return unavailable();
    const data = value as Record<string, unknown>;
    const fields = ['userId', 'emailVerified', 'sessionKind', 'permissions', 'expiresAt', 'absoluteExpiresAt'];
    if (Object.keys(data).length !== fields.length || fields.some(field => !(field in data)) ||
        typeof data.userId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(data.userId) ||
        typeof data.emailVerified !== 'boolean' || typeof data.sessionKind !== 'string' ||
        !['USER', 'PRIVILEGED'].includes(data.sessionKind) ||
        !Array.isArray(data.permissions) || data.permissions.length > 100 ||
        new Set(data.permissions).size !== data.permissions.length ||
        data.permissions.some(permission => typeof permission !== 'string' || !permission || permission.length > 128) ||
        typeof data.expiresAt !== 'string' || typeof data.absoluteExpiresAt !== 'string') return unavailable();
    const expiry = new Date(data.expiresAt);
    const absolute = new Date(data.absoluteExpiresAt);
    if (!Number.isFinite(expiry.getTime()) || !Number.isFinite(absolute.getTime()) ||
        expiry.toISOString() !== data.expiresAt || absolute.toISOString() !== data.absoluteExpiresAt ||
        expiry > absolute) return unavailable();
    return NextResponse.json({ userId: data.userId, emailVerified: data.emailVerified,
      sessionKind: data.sessionKind, permissions: data.permissions,
      expiresAt: data.expiresAt, absoluteExpiresAt: data.absoluteExpiresAt }, { headers: {
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
      'x-request-id': requestId,
    } });
  } catch (error) {
    logBffFailure(context, stage, safeErrorType(error));
    return errorResponse(503, requestId);
  }
}
