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
const POSTGRES_BIGINT = /^[1-9][0-9]{0,18}$/;
const SHA256_BASE64 = /^[A-Za-z0-9+/]{43}=$/;
const UPLOAD_STATES = ['UPLOAD_PENDING', 'VERIFYING_UPLOAD', 'PROCESSING', 'READY', 'FAILED', 'EXPIRED', 'CANCELLED'];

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
    const reply = await fetch(new URL(`/internal/seller/listings/${listingId}/uploads/read`, boundary.internal), {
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
    if (!validUploadStatusResult(value, listingId)) {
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

export async function POST(request: NextRequest,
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
      command = await readInternalJson(new Response(request.body,
        { headers: { 'Content-Type': 'application/json' } }));
    } catch {
      return errorResponse(400, requestId);
    }
    if (!validCommand(command)) return errorResponse(400, requestId);

    stage = 'internal_identity';
    const reply = await fetch(new URL(`/internal/seller/listings/${listingId}/uploads`, boundary.internal), {
      method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'x-internal-service-credential': boundary.credential,
        'x-request-id': requestId },
      body: JSON.stringify({ credential: boundary.sessionCredential, csrfToken: boundary.csrfToken,
        origin: boundary.origin.origin, idempotencyKey: boundary.idempotencyKey, command }),
    });
    if (reply.status !== 201) {
      await reply.body?.cancel();
      if ([400, 401, 403, 404, 409].includes(reply.status)) {
        return errorResponse(mapInternalStatus(reply.status), requestId);
      }
      logBffFailure(requestContext, stage, 'UpstreamHttpError', reply.status, 'bff.listing.request.failed');
      return errorResponse(503, requestId);
    }
    stage = 'internal_response';
    const value = await readInternalJson(reply);
    if (!validResult(value)) {
      logBffFailure(requestContext, stage, 'InvalidUpstreamResponse', undefined, 'bff.listing.request.failed');
      return errorResponse(503, requestId);
    }
    return NextResponse.json(value, { status: 201,
      headers: { ...sellerResponseHeaders, 'x-request-id': requestId } });
  } catch (error) {
    if (error instanceof BrowserSellerBoundaryError) return errorResponse(error.status, requestId);
    logBffFailure(requestContext, stage, safeErrorType(error), undefined, 'bff.listing.request.failed');
    return errorResponse(503, requestId);
  }
}

function validCommand(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const command = value as Record<string, unknown>;
  return Object.keys(command).length === 5 &&
    typeof command.expectedVersion === 'string' && POSTGRES_BIGINT.test(command.expectedVersion) &&
    (command.expectedVersion.length < 19 || command.expectedVersion <= '9223372036854775807') &&
    typeof command.expectedManifestRevision === 'string' && POSTGRES_BIGINT.test(command.expectedManifestRevision) &&
    (command.expectedManifestRevision.length < 19 || command.expectedManifestRevision <= '9223372036854775807') &&
    typeof command.sizeBytes === 'number' && Number.isSafeInteger(command.sizeBytes) &&
    command.sizeBytes >= 1 && command.sizeBytes <= 8_388_608 &&
    ['image/jpeg', 'image/png', 'image/webp'].includes(String(command.contentType)) &&
    typeof command.sha256 === 'string' && /^[0-9a-f]{64}$/.test(command.sha256);
}

function validResult(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  if (Object.keys(result).length !== 3 || typeof result.intentId !== 'string' || !UUID.test(result.intentId) ||
    typeof result.expiresAt !== 'string' || !Number.isFinite(Date.parse(result.expiresAt)) ||
    Date.parse(result.expiresAt) <= Date.now()) return false;
  if (result.capability === null) return true;
  if (!result.capability || typeof result.capability !== 'object' || Array.isArray(result.capability)) return false;
  const capability = result.capability as Record<string, unknown>;
  if (Object.keys(capability).length !== 4 || typeof capability.url !== 'string' || capability.url.length > 8192 ||
    capability.method !== 'PUT' || typeof capability.expiresAt !== 'string' ||
    !Number.isFinite(Date.parse(capability.expiresAt)) || Date.parse(capability.expiresAt) <= Date.now() ||
    Date.parse(capability.expiresAt) > Date.parse(result.expiresAt) ||
    !capability.headers || typeof capability.headers !== 'object' || Array.isArray(capability.headers)) return false;
  const url = new URL(capability.url);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) return false;
  const headers = capability.headers as Record<string, unknown>;
  if (Object.keys(headers).length !== 3 ||
    !['image/jpeg', 'image/png', 'image/webp'].includes(String(headers['content-type'])) ||
    headers['if-none-match'] !== '*' || typeof headers['x-amz-checksum-sha256'] !== 'string' ||
    !SHA256_BASE64.test(headers['x-amz-checksum-sha256'])) return false;
  try {
    return Buffer.from(headers['x-amz-checksum-sha256'], 'base64').toString('base64') ===
      headers['x-amz-checksum-sha256'];
  } catch {
    return false;
  }
}

function validUploadStatusResult(value: unknown, listingId: string): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  if (Object.keys(result).length !== 4 || result.listingId !== listingId ||
    typeof result.version !== 'string' || !validPostgresBigint(result.version) ||
    typeof result.manifestRevision !== 'string' || !validPostgresBigint(result.manifestRevision) ||
    !Array.isArray(result.uploads) || result.uploads.length > 64) return false;
  const intentIds = new Set<string>();
  return result.uploads.every((item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const upload = item as Record<string, unknown>;
    if (Object.keys(upload).length !== 5 || typeof upload.intentId !== 'string' || !UUID.test(upload.intentId) ||
      typeof upload.state !== 'string' || !UPLOAD_STATES.includes(upload.state) ||
      typeof upload.expiresAt !== 'string' || !Number.isFinite(Date.parse(upload.expiresAt)) ||
      !(upload.assetId === null || (typeof upload.assetId === 'string' && UUID.test(upload.assetId))) ||
      !(upload.position === null || (Number.isInteger(upload.position) &&
        (upload.position as number) >= 0 && (upload.position as number) <= 7)) ||
      ((upload.state === 'PROCESSING' || upload.state === 'READY') && upload.assetId === null) ||
      (upload.position !== null && upload.state !== 'READY')) return false;
    const intentId = upload.intentId.toLowerCase();
    if (intentIds.has(intentId)) return false;
    intentIds.add(intentId);
    return true;
  });
}

function validPostgresBigint(value: string): boolean {
  return POSTGRES_BIGINT.test(value) &&
    (value.length < 19 || value <= '9223372036854775807');
}
