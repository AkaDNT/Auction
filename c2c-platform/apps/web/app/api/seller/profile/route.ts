import 'server-only';
import { NextResponse, type NextRequest } from 'next/server';
import { errorResponse } from '../../../../server/auth/http-error-response';
import { createBffRequestContext, logBffFailure, safeErrorType,
  type BffFailureStage } from '../../../../server/auth/bff-failure-log';
import { readInternalJson } from '../../../../server/auth/read-internal-json';
import { BrowserSellerBoundaryError, mapInternalStatus, readSellerBoundary,
  sellerResponseHeaders } from '../../../../server/seller/browser-seller-boundary';

export const runtime = 'nodejs';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(request: NextRequest): Promise<NextResponse> {
  const context = createBffRequestContext();
  const { requestId } = context;
  let stage: BffFailureStage = 'configuration';
  const unavailable = (upstreamStatus?: number) => {
    logBffFailure(context, stage, upstreamStatus === undefined ? 'RequestFailure' : 'UpstreamHttpError',
      upstreamStatus, 'bff.seller.request.failed');
    return errorResponse(503, requestId);
  };
  try {
    const boundary = readSellerBoundary(request, false);
    stage = 'internal_identity';
    const reply = await fetch(new URL('/internal/seller/profile/read', boundary.internal), {
      method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'x-internal-service-credential': boundary.credential,
        'x-request-id': requestId },
      body: JSON.stringify({ credential: boundary.sessionCredential }),
    });
    if (reply.status !== 200) {
      await reply.body?.cancel();
      if (reply.status === 401 || reply.status === 403) return errorResponse(reply.status, requestId);
      return unavailable(reply.status);
    }
    stage = 'internal_response';
    const value = await readInternalJson(reply);
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1 ||
        !('profile' in value)) return unavailable();
    if (value.profile === null) return NextResponse.json({ profile: null }, {
      headers: { ...sellerResponseHeaders, 'x-request-id': requestId },
    });
    if (typeof value.profile !== 'object' || Array.isArray(value.profile)) return unavailable();
    const profile = value.profile as Record<string, unknown>;
    const fields = ['sellerId', 'profileVersion', 'status', 'testData', 'fakeDisplayName', 'fakeDescription'];
    if (Object.keys(profile).length !== fields.length || fields.some(field => !(field in profile)) ||
        typeof profile.sellerId !== 'string' || !UUID.test(profile.sellerId) ||
        typeof profile.profileVersion !== 'string' || !/^[1-9][0-9]{0,18}$/.test(profile.profileVersion) ||
        typeof profile.status !== 'string' || !['PENDING_REVIEW', 'APPROVED', 'REJECTED', 'SUSPENDED'].includes(profile.status) ||
        profile.testData !== true || typeof profile.fakeDisplayName !== 'string' ||
        typeof profile.fakeDescription !== 'string') return unavailable();
    return NextResponse.json({ profile }, { headers: { ...sellerResponseHeaders, 'x-request-id': requestId } });
  } catch (error) {
    if (error instanceof BrowserSellerBoundaryError) return errorResponse(error.status, requestId);
    logBffFailure(context, stage, safeErrorType(error), undefined, 'bff.seller.request.failed');
    return errorResponse(503, requestId);
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const context = createBffRequestContext();
  const { requestId } = context;
  let stage: BffFailureStage = 'configuration';
  const unavailable = (upstreamStatus?: number) => {
    logBffFailure(context, stage, upstreamStatus === undefined ? 'RequestFailure' : 'UpstreamHttpError',
      upstreamStatus, 'bff.seller.request.failed');
    return errorResponse(503, requestId);
  };
  try {
    const boundary = readSellerBoundary(request, true);
    let command: unknown;
    try {
      command = await readInternalJson(new Response(request.body, { headers: { 'Content-Type': 'application/json' } }));
    } catch {
      return errorResponse(400, requestId);
    }
    stage = 'internal_identity';
    const reply = await fetch(new URL('/internal/seller/profile/submit', boundary.internal), {
      method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'x-internal-service-credential': boundary.credential,
        'x-request-id': requestId },
      body: JSON.stringify({ credential: boundary.sessionCredential, csrfToken: boundary.csrfToken,
        origin: boundary.origin.origin, idempotencyKey: boundary.idempotencyKey, command }),
    });
    if (reply.status !== 201) {
      await reply.body?.cancel();
      if ([400, 401, 403, 409].includes(reply.status)) return errorResponse(mapInternalStatus(reply.status), requestId);
      return unavailable(reply.status);
    }
    stage = 'internal_response';
    const value = await readInternalJson(reply);
    if (!validResult(value)) return unavailable();
    return NextResponse.json(value, { status: 201,
      headers: { ...sellerResponseHeaders, 'x-request-id': requestId } });
  } catch (error) {
    if (error instanceof BrowserSellerBoundaryError) return errorResponse(error.status, requestId);
    logBffFailure(context, stage, safeErrorType(error), undefined, 'bff.seller.request.failed');
    return errorResponse(503, requestId);
  }
}

function validResult(value: unknown): value is { sellerId: string; profileVersion: string; status: 'PENDING_REVIEW' } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const data = value as Record<string, unknown>;
  return Object.keys(data).length === 3 && typeof data.sellerId === 'string' && UUID.test(data.sellerId) &&
    typeof data.profileVersion === 'string' && /^[1-9][0-9]{0,18}$/.test(data.profileVersion) &&
    data.status === 'PENDING_REVIEW';
}
