import 'server-only';
import { NextResponse, type NextRequest } from 'next/server';
import { localIdentityConfig } from '../../../../../server/auth/local-identity-config';
import { errorResponse } from '../../../../../server/auth/http-error-response';
import { readInternalJson } from '../../../../../server/auth/read-internal-json';
import { createBffRequestContext, logBffFailure, safeErrorType } from '../../../../../server/auth/bff-failure-log';

export const runtime = 'nodejs';

export async function POST(request: NextRequest): Promise<NextResponse> {
  const context = createBffRequestContext();
  try {
    const { origin, internal, credential: serviceCredential } = localIdentityConfig();
    const url = new URL(request.url);
    if (url.origin !== origin.origin || url.search || request.headers.get('origin') !== origin.origin ||
        (request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin')) {
      return errorResponse(403, context.requestId);
    }
    const credential = request.cookies.get('auction-session-local')?.value;
    const csrfToken = request.cookies.get('auction-csrf-local')?.value;
    if (!credential || !/^[A-Za-z0-9_-]{43}$/.test(credential)) return errorResponse(401, context.requestId);
    if (!csrfToken || !/^[A-Za-z0-9_-]{43}$/.test(csrfToken) || request.headers.get('x-csrf-token') !== csrfToken) {
      return errorResponse(403, context.requestId);
    }
    if ((await request.arrayBuffer()).byteLength !== 0) return errorResponse(400, context.requestId);
    const reply = await fetch(new URL('/internal/identity/mfa/totp/enrollment', internal), {
      method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'x-internal-service-credential': serviceCredential,
        'x-request-id': context.requestId },
      body: JSON.stringify({ credential, csrfToken, origin: origin.origin }),
    });
    if (reply.status !== 201) {
      await reply.body?.cancel();
      if (reply.status === 400 || reply.status === 401 || reply.status === 403 || reply.status === 409) {
        return errorResponse(reply.status, context.requestId);
      }
      return errorResponse(503, context.requestId);
    }
    const body = await readInternalJson(reply);
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 ||
        !('secretCode' in body) || typeof body.secretCode !== 'string' ||
        !/^[A-Z2-7]{16,128}$/i.test(body.secretCode)) return errorResponse(503, context.requestId);
    const uri = new URL('otpauth://totp/Auction%20C2C');
    uri.searchParams.set('secret', body.secretCode);
    uri.searchParams.set('issuer', 'Auction C2C');
    uri.searchParams.set('algorithm', 'SHA1');
    uri.searchParams.set('digits', '6');
    uri.searchParams.set('period', '30');
    return NextResponse.json({ secretCode: body.secretCode, otpauthUri: uri.href }, { status: 201,
      headers: { 'Cache-Control': 'no-store', Expires: '0', Pragma: 'no-cache', 'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff', 'x-request-id': context.requestId } });
  } catch (error) {
    logBffFailure(context, 'internal_identity', safeErrorType(error));
    return errorResponse(503, context.requestId);
  }
}
