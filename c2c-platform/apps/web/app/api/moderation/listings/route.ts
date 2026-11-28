import 'server-only';
import { NextResponse, type NextRequest } from 'next/server';
import { createBffRequestContext, logBffFailure, safeErrorType } from '../../../../server/auth/bff-failure-log';
import { BrowserSessionBoundaryError, readBrowserSessionBoundary } from '../../../../server/auth/browser-session-boundary';
import { errorResponse } from '../../../../server/auth/http-error-response';
import { forwardModerationJson, isQueueProjection, readModerationCsrf } from '../../../../server/moderation/listing-moderation-bff';

export const runtime = 'nodejs';

export async function GET(request: NextRequest): Promise<NextResponse> {
  const context = createBffRequestContext();
  let stage: 'configuration' | 'internal_identity' = 'configuration';
  try {
    const boundary = readBrowserSessionBoundary(request, false, true);
    const csrfToken = readModerationCsrf(request);
    const params = new URL(request.url).searchParams;
    if ([...params.keys()].some(key => key !== 'limit' && key !== 'cursor') ||
        params.getAll('limit').length > 1 || params.getAll('cursor').length > 1) return errorResponse(400, context.requestId);
    const rawLimit = params.get('limit');
    const limit = rawLimit === null ? 20 : Number(rawLimit);
    const cursor = params.get('cursor');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
        (cursor !== null && (cursor.length < 1 || cursor.length > 512))) return errorResponse(400, context.requestId);
    stage = 'internal_identity';
    return await forwardModerationJson({ context, boundary,
      path: '/internal/moderation/listings/queue/read',
      body: { credential: boundary.sessionCredential, csrfToken, origin: boundary.origin.origin,
        limit, ...(cursor === null ? {} : { cursor }) }, validate: isQueueProjection });
  } catch (error) {
    if (error instanceof BrowserSessionBoundaryError) return errorResponse(error.status, context.requestId);
    logBffFailure(context, stage, safeErrorType(error), undefined, 'bff.moderation.request.failed');
    return errorResponse(503, context.requestId);
  }
}
