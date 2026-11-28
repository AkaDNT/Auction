import 'server-only';
import { NextResponse, type NextRequest } from 'next/server';
import { errorResponse } from '../../../../../../server/auth/http-error-response';
import { createBffRequestContext, logBffFailure, safeErrorType,
  type BffFailureStage } from '../../../../../../server/auth/bff-failure-log';
import { readInternalJson } from '../../../../../../server/auth/read-internal-json';
import { BrowserSellerBoundaryError, mapInternalStatus, readSellerBoundary,
  sellerResponseHeaders } from '../../../../../../server/seller/browser-seller-boundary';

export const runtime = 'nodejs';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: NextRequest,
  context: { params: Promise<{ sellerId: string }> }): Promise<NextResponse> {
  const requestContext = createBffRequestContext();
  const { requestId } = requestContext;
  let stage: BffFailureStage = 'configuration';
  const unavailable = (upstreamStatus?: number) => {
    logBffFailure(requestContext, stage,
      upstreamStatus === undefined ? 'RequestFailure' : 'UpstreamHttpError', upstreamStatus,
      'bff.moderation.request.failed');
    return errorResponse(503, requestId);
  };
  try {
    const boundary = readSellerBoundary(request, true);
    const { sellerId } = await context.params;
    if (!UUID.test(sellerId)) return errorResponse(400, requestId);
    let command: unknown;
    try {
      command = await readInternalJson(new Response(request.body, { headers: { 'Content-Type': 'application/json' } }));
    } catch {
      return errorResponse(400, requestId);
    }
    stage = 'internal_identity';
    const reply = await fetch(new URL(`/internal/seller/profiles/${sellerId}/review`, boundary.internal), {
      method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'x-internal-service-credential': boundary.credential,
        'x-request-id': requestId },
      body: JSON.stringify({ credential: boundary.sessionCredential, csrfToken: boundary.csrfToken,
        origin: boundary.origin.origin, idempotencyKey: boundary.idempotencyKey, command }),
    });
    if (reply.status !== 200) {
      await reply.body?.cancel();
      if ([400, 401, 403, 409].includes(reply.status)) return errorResponse(mapInternalStatus(reply.status), requestId);
      return unavailable(reply.status);
    }
    stage = 'internal_response';
    const value = await readInternalJson(reply);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return unavailable();
    const data = value as Record<string, unknown>;
    if (Object.keys(data).length !== 3 || data.sellerId !== sellerId || typeof data.profileVersion !== 'string' ||
        !/^[1-9][0-9]{0,18}$/.test(data.profileVersion) ||
        (data.status !== 'APPROVED' && data.status !== 'REJECTED')) return unavailable();
    return NextResponse.json({ sellerId: data.sellerId, profileVersion: data.profileVersion, status: data.status }, {
      headers: { ...sellerResponseHeaders, 'x-request-id': requestId },
    });
  } catch (error) {
    if (error instanceof BrowserSellerBoundaryError) return errorResponse(error.status, requestId);
    logBffFailure(requestContext, stage, safeErrorType(error), undefined, 'bff.moderation.request.failed');
    return errorResponse(503, requestId);
  }
}
