import 'server-only';
import { NextResponse, type NextRequest } from 'next/server';
import { errorResponse } from '../../../../../../../server/auth/http-error-response';
import { createBffRequestContext, logBffFailure, safeErrorType,
  type BffFailureStage } from '../../../../../../../server/auth/bff-failure-log';
import { readInternalJson } from '../../../../../../../server/auth/read-internal-json';
import { BrowserSellerBoundaryError, mapInternalStatus, readSellerBoundary,
  sellerResponseHeaders } from '../../../../../../../server/seller/browser-seller-boundary';

export const runtime = 'nodejs';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function DELETE(request: NextRequest,
  context: { params: Promise<{ listingId: string; intentId: string }> }): Promise<NextResponse> {
  const requestContext = createBffRequestContext();
  const { requestId } = requestContext;
  let stage: BffFailureStage = 'configuration';
  try {
    const { listingId, intentId } = await context.params;
    if (!UUID.test(listingId) || !UUID.test(intentId)) return errorResponse(400, requestId);
    const boundary = readSellerBoundary(request, true);

    stage = 'internal_identity';
    const reply = await fetch(new URL(`/internal/seller/listings/${listingId}/uploads/${intentId}/cancel`,
      boundary.internal), {
      method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'x-internal-service-credential': boundary.credential,
        'x-request-id': requestId },
      body: JSON.stringify({ credential: boundary.sessionCredential, csrfToken: boundary.csrfToken,
        origin: boundary.origin.origin, idempotencyKey: boundary.idempotencyKey, command: {} }),
    });
    if (reply.status !== 200) {
      await reply.body?.cancel();
      if ([400, 401, 403, 404, 409].includes(reply.status)) {
        return errorResponse(mapInternalStatus(reply.status), requestId);
      }
      logBffFailure(requestContext, stage, 'UpstreamHttpError', reply.status, 'bff.listing.request.failed');
      return errorResponse(503, requestId);
    }

    stage = 'internal_response';
    const value = await readInternalJson(reply);
    if (!validResult(value, listingId, intentId)) {
      logBffFailure(requestContext, stage, 'InvalidUpstreamResponse', undefined, 'bff.listing.request.failed');
      return errorResponse(503, requestId);
    }
    return NextResponse.json(value, { headers: { ...sellerResponseHeaders, 'x-request-id': requestId } });
  } catch (error) {
    if (error instanceof BrowserSellerBoundaryError) return errorResponse(error.status, requestId);
    logBffFailure(requestContext, stage, safeErrorType(error), undefined, 'bff.listing.request.failed');
    return errorResponse(503, requestId);
  }
}

function validResult(value: unknown, listingId: string, intentId: string): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  return Object.keys(result).length === 3 && result.listingId === listingId && result.intentId === intentId &&
    result.state === 'CANCELLED';
}
