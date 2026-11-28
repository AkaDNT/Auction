import 'server-only';

import { NextResponse } from 'next/server';
import { errorResponse } from '../auth/http-error-response';
import { logBffFailure, safeErrorType, type BffRequestContext } from '../auth/bff-failure-log';
import { readInternalJson } from '../auth/read-internal-json';
import { BrowserSessionBoundaryError, browserSessionResponseHeaders, mapInternalStatus } from '../auth/browser-session-boundary';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const VERSION = /^[1-9][0-9]{0,18}$/;

type Boundary = { origin: URL; internal: URL; credential: string; sessionCredential: string } &
  Partial<{ csrfToken: string; idempotencyKey: string }>;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

export function readModerationCsrf(request: Request): string {
  const cookie = request.headers.get('cookie') ?? '';
  const match = /(?:^|;\s*)auction-csrf-local=([A-Za-z0-9_-]{43})(?:;|$)/.exec(cookie);
  if (!match || !TOKEN.test(match[1]!)) throw new BrowserSessionBoundaryError(403);
  return match[1]!;
}

export async function readModerationBody(request: Request): Promise<unknown> {
  try {
    return await readInternalJson(new Response(request.body, {
      headers: { 'Content-Type': request.headers.get('content-type') ?? '' },
    }));
  } catch {
    throw new BrowserSessionBoundaryError(400);
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isPrivateReadUrl(value: unknown): value is { url: string; expiresAt: string } {
  if (!isRecord(value) || !hasExactKeys(value, ['url', 'expiresAt']) ||
      typeof value.url !== 'string' || value.url.length > 8192 || !isTimestamp(value.expiresAt)) return false;
  const expiry = Date.parse(value.expiresAt);
  if (expiry <= Date.now() || expiry > Date.now() + 65_000) return false;
  try {
    const url = new URL(value.url);
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash;
  } catch { return false; }
}

export function isQueueProjection(value: unknown): boolean {
  if (!isRecord(value) || !hasExactKeys(value, ['items', 'nextCursor']) || !Array.isArray(value.items) ||
      value.items.length > 50 || !(value.nextCursor === null ||
        (typeof value.nextCursor === 'string' && value.nextCursor.length > 0 && value.nextCursor.length <= 512))) return false;
  return value.items.every(item => isRecord(item) && hasExactKeys(item,
    ['listingId', 'version', 'submittedAt', 'title', 'categoryCode', 'conditionCode']) &&
    isUuid(item.listingId) && typeof item.version === 'string' && VERSION.test(item.version) &&
    isTimestamp(item.submittedAt) && typeof item.title === 'string' && item.title.length >= 5 && item.title.length <= 120 &&
    typeof item.categoryCode === 'string' && item.categoryCode.length > 0 && item.categoryCode.length <= 80 &&
    typeof item.conditionCode === 'string' && item.conditionCode.length > 0 && item.conditionCode.length <= 80);
}

export function isPreviewProjection(value: unknown, listingId: string): boolean {
  if (!isRecord(value) || !hasExactKeys(value, ['listingId', 'listingVersion', 'manifestRevision', 'submittedAt',
    'title', 'description', 'categoryCode', 'conditionCode', 'images']) || value.listingId !== listingId ||
      typeof value.listingVersion !== 'string' || !VERSION.test(value.listingVersion) ||
      typeof value.manifestRevision !== 'string' || !VERSION.test(value.manifestRevision) ||
      !isTimestamp(value.submittedAt) || typeof value.title !== 'string' || value.title.length < 5 || value.title.length > 120 ||
      typeof value.description !== 'string' || value.description.length < 20 || value.description.length > 5000 ||
      typeof value.categoryCode !== 'string' || value.categoryCode.length < 1 || value.categoryCode.length > 80 ||
      typeof value.conditionCode !== 'string' || value.conditionCode.length < 1 || value.conditionCode.length > 80 ||
      !Array.isArray(value.images) || value.images.length < 1 || value.images.length > 8) return false;
  return value.images.every((image, index) => isRecord(image) && hasExactKeys(image,
    ['assetId', 'position', 'thumbnail', 'detail']) && isUuid(image.assetId) && image.position === index &&
    isPrivateReadUrl(image.thumbnail) && isPrivateReadUrl(image.detail));
}

export function isReviewResult(value: unknown, listingId: string): boolean {
  return isRecord(value) && hasExactKeys(value, ['listingId', 'listingVersion', 'decision', 'status', 'version']) &&
    value.listingId === listingId && typeof value.listingVersion === 'string' && VERSION.test(value.listingVersion) &&
    (value.decision === 'APPROVED' || value.decision === 'REJECTED') && value.status === value.decision &&
    typeof value.version === 'string' && VERSION.test(value.version);
}

export function isSuspensionResult(value: unknown, listingId: string): boolean {
  return isRecord(value) && hasExactKeys(value, ['listingId', 'status', 'version', 'auctionHandoff']) &&
    value.listingId === listingId && value.status === 'SUSPENDED' && typeof value.version === 'string' &&
    VERSION.test(value.version) && value.auctionHandoff === 'PENDING';
}

export function isReviewCommand(value: unknown): value is {
  testData: true; listingVersion: string; decision: 'APPROVED' | 'REJECTED'; reason: string;
} {
  return isRecord(value) && hasExactKeys(value, ['testData', 'listingVersion', 'decision', 'reason']) &&
    value.testData === true && typeof value.listingVersion === 'string' && VERSION.test(value.listingVersion) &&
    (value.decision === 'APPROVED' || value.decision === 'REJECTED') && validReason(value.reason);
}

export function isSuspensionCommand(value: unknown): value is { testData: true; reason: string } {
  return isRecord(value) && hasExactKeys(value, ['testData', 'reason']) && value.testData === true &&
    validReason(value.reason);
}

function validReason(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  const points = [...trimmed].length;
  return points >= 10 && points <= 1000;
}

export async function forwardModerationJson(input: {
  context: BffRequestContext;
  boundary: Boundary;
  path: string;
  body: unknown;
  successStatus?: number;
  validate: (value: unknown) => boolean;
}): Promise<NextResponse> {
  const { context, boundary, path, body, validate } = input;
  const { requestId } = context;
  const successStatus = input.successStatus ?? 200;
  let stage: 'internal_identity' | 'internal_response' = 'internal_identity';
  try {
    const reply = await fetch(new URL(path, boundary.internal), {
      method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'x-internal-service-credential': boundary.credential,
        'x-request-id': requestId },
      body: JSON.stringify(body),
    });
    if (reply.status !== successStatus) {
      await reply.body?.cancel();
      if ([400, 401, 403, 404, 409].includes(reply.status)) {
        return errorResponse(mapInternalStatus(reply.status), requestId);
      }
      logBffFailure(context, stage, 'UpstreamHttpError', reply.status, 'bff.moderation.request.failed');
      return errorResponse(503, requestId);
    }
    stage = 'internal_response';
    const value = await readInternalJson(reply);
    if (!validate(value)) {
      logBffFailure(context, stage, 'InvalidUpstreamResponse', undefined,
        'bff.moderation.request.failed');
      return errorResponse(503, requestId);
    }
    return NextResponse.json(value, { status: successStatus, headers: {
      ...browserSessionResponseHeaders, 'x-request-id': requestId,
    } });
  } catch (error) {
    logBffFailure(context, stage, safeErrorType(error), undefined, 'bff.moderation.request.failed');
    return errorResponse(503, requestId);
  }
}

export function moderationBoundaryError(error: unknown, requestId: string): NextResponse | null {
  return error instanceof BrowserSessionBoundaryError ? errorResponse(error.status, requestId) : null;
}
