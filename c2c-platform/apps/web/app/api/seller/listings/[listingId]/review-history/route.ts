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
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const VERSION = /^[1-9][0-9]{0,18}$/;

export async function GET(request: NextRequest,
  context: { params: Promise<{ listingId: string }> }): Promise<NextResponse> {
  const requestContext = createBffRequestContext();
  const { requestId } = requestContext;
  let stage: BffFailureStage = 'configuration';
  try {
    const { listingId } = await context.params;
    if (!UUID.test(listingId)) return errorResponse(400, requestId);
    const boundary = readSellerBoundary(request, false);
    const csrfToken = request.cookies.get('auction-csrf-local')?.value;
    if (!csrfToken || !TOKEN.test(csrfToken)) return errorResponse(403, requestId);

    stage = 'internal_identity';
    const reply = await fetch(new URL(`/internal/moderation/listings/${listingId}/own-history/read`, boundary.internal), {
      method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'x-internal-service-credential': boundary.credential,
        'x-request-id': requestId },
      body: JSON.stringify({ credential: boundary.sessionCredential, csrfToken, origin: boundary.origin.origin }),
    });
    if (reply.status !== 200) {
      await reply.body?.cancel();
      if ([400, 401, 403, 404].includes(reply.status)) {
        return errorResponse(mapInternalStatus(reply.status), requestId);
      }
      logBffFailure(requestContext, stage, 'UpstreamHttpError', reply.status, 'bff.listing.request.failed');
      return errorResponse(503, requestId);
    }
    stage = 'internal_response';
    const value = await readInternalJson(reply);
    if (!validResult(value, listingId)) {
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

function validResult(value: unknown, listingId: string): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  if (Object.keys(result).length !== 2 || result.listingId !== listingId ||
      !Array.isArray(result.items) || result.items.length > 50) return false;
  return result.items.every((item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const entry = item as Record<string, unknown>;
    return Object.keys(entry).length === 4 && typeof entry.listingVersion === 'string' && VERSION.test(entry.listingVersion) &&
      (entry.decision === 'APPROVED' || entry.decision === 'REJECTED') &&
      typeof entry.reason === 'string' && [...entry.reason.trim()].length >= 10 && [...entry.reason.trim()].length <= 1000 &&
      typeof entry.decidedAt === 'string' && Number.isFinite(Date.parse(entry.decidedAt));
  });
}
