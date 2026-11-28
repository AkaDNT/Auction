import 'server-only';
import { NextResponse, type NextRequest } from 'next/server';
import { errorResponse } from '../../../../../../server/auth/http-error-response';
import { createBffRequestContext, logBffFailure, safeErrorType, type BffFailureStage } from '../../../../../../server/auth/bff-failure-log';
import { readInternalJson } from '../../../../../../server/auth/read-internal-json';
import { BrowserSellerBoundaryError, mapInternalStatus, readSellerBoundary, sellerResponseHeaders } from '../../../../../../server/seller/browser-seller-boundary';

export const runtime = 'nodejs';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_POSTGRES_BIGINT = '9223372036854775807';

export async function GET(request: NextRequest,
  context: { params: Promise<{ listingId: string }> }): Promise<NextResponse> {
  const requestContext = createBffRequestContext();
  const { requestId } = requestContext;
  let stage: BffFailureStage = 'configuration';
  try {
    const { listingId } = await context.params;
    if (!UUID.test(listingId)) return errorResponse(400, requestId);
    const boundary = readSellerBoundary(request, false);
    stage = 'internal_identity';
    const reply = await fetch(new URL(`/internal/seller/listings/${listingId}/media/read`, boundary.internal), {
      method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'x-internal-service-credential': boundary.credential,
        'x-request-id': requestId },
      body: JSON.stringify({ credential: boundary.sessionCredential }),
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
    if (!validReadResult(value, listingId)) {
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

export async function PUT(request: NextRequest,
  context: { params: Promise<{ listingId: string }> }): Promise<NextResponse> {
  const requestContext = createBffRequestContext();
  const { requestId } = requestContext;
  let stage: BffFailureStage = 'configuration';
  try {
    const { listingId } = await context.params;
    if (!UUID.test(listingId)) return errorResponse(400, requestId);
    const boundary = readSellerBoundary(request, true);
    let command: unknown;
    try {
      command = await readInternalJson(new Response(request.body, { headers: { 'Content-Type': 'application/json' } }));
    } catch {
      return errorResponse(400, requestId);
    }
    stage = 'internal_identity';
    const reply = await fetch(new URL(`/internal/seller/listings/${listingId}/media`, boundary.internal), {
      method: 'PUT', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'x-internal-service-credential': boundary.credential,
        'x-request-id': requestId },
      body: JSON.stringify({ credential: boundary.sessionCredential, csrfToken: boundary.csrfToken,
        origin: boundary.origin.origin, idempotencyKey: boundary.idempotencyKey, command }),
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
  if (Object.keys(result).length !== 4 || result.listingId !== listingId ||
    typeof result.version !== 'string' || !isPositivePostgresBigint(result.version) ||
    typeof result.manifestRevision !== 'string' || !isPositivePostgresBigint(result.manifestRevision) ||
    !Array.isArray(result.assetIds) || result.assetIds.length > 8 ||
    result.assetIds.some(id => typeof id !== 'string' || !UUID.test(id))) return false;
  return new Set((result.assetIds as string[]).map(id => id.toLowerCase())).size === result.assetIds.length;
}

function isPositivePostgresBigint(value: string): boolean {
  return /^[1-9][0-9]{0,18}$/.test(value) &&
    (value.length < 19 || value <= MAX_POSTGRES_BIGINT);
}

function validReadResult(value: unknown, listingId: string): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  if (Object.keys(result).length !== 4 || result.listingId !== listingId ||
    typeof result.version !== 'string' || !isPositivePostgresBigint(result.version) ||
    typeof result.manifestRevision !== 'string' || !isPositivePostgresBigint(result.manifestRevision) ||
    !Array.isArray(result.items) || result.items.length > 8) return false;

  const assetIds = new Set<string>();
  const positions = new Set<number>();
  return result.items.every((item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const mediaItem = item as Record<string, unknown>;
    if (Object.keys(mediaItem).length !== 3 || typeof mediaItem.assetId !== 'string' ||
      !UUID.test(mediaItem.assetId) || !Number.isInteger(mediaItem.position) ||
      (mediaItem.position as number) < 0 || (mediaItem.position as number) > 7 ||
      !mediaItem.variants || typeof mediaItem.variants !== 'object' || Array.isArray(mediaItem.variants)) return false;
    const variants = mediaItem.variants as Record<string, unknown>;
    if (Object.keys(variants).length !== 2 || !validReadCapability(variants.thumbnail) ||
      !validReadCapability(variants.detail)) return false;
    const assetId = mediaItem.assetId.toLowerCase();
    if (assetIds.has(assetId) || positions.has(mediaItem.position as number)) return false;
    assetIds.add(assetId);
    positions.add(mediaItem.position as number);
    return true;
  });
}

function validReadCapability(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const capability = value as Record<string, unknown>;
  if (Object.keys(capability).length !== 2 || typeof capability.url !== 'string' ||
    typeof capability.expiresAt !== 'string' || !Number.isFinite(Date.parse(capability.expiresAt))) return false;
  try {
    const url = new URL(capability.url);
    const ttl = Number(url.searchParams.get('X-Amz-Expires'));
    const signingTimestamp = parseAmzSigningTimestamp(url.searchParams.get('X-Amz-Date'));
    const expiresAt = Date.parse(capability.expiresAt);
    const now = Date.now();
    return url.protocol === 'https:' && !url.username && !url.password &&
      Number.isInteger(ttl) && ttl > 0 && ttl <= 60 && Boolean(url.searchParams.get('versionId')) &&
      signingTimestamp !== null && signingTimestamp <= now + 5_000 &&
      expiresAt === signingTimestamp + ttl * 1_000 && expiresAt > now && expiresAt <= now + 65_000;
  } catch {
    return false;
  }
}

function parseAmzSigningTimestamp(value: string | null): number | null {
  if (!value || !/^\d{8}T\d{6}Z$/.test(value)) return null;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  const hour = Number(value.slice(9, 11));
  const minute = Number(value.slice(11, 13));
  const second = Number(value.slice(13, 15));
  const timestamp = Date.UTC(year, month - 1, day, hour, minute, second);
  const parsed = new Date(timestamp);
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day && parsed.getUTCHours() === hour &&
    parsed.getUTCMinutes() === minute && parsed.getUTCSeconds() === second
    ? timestamp
    : null;
}
