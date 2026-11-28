import 'server-only';
import { NextResponse, type NextRequest } from 'next/server';
import { createBffRequestContext, logBffFailure, safeErrorType } from '../../../../../../server/auth/bff-failure-log';
import { BrowserSessionBoundaryError, readBrowserSessionBoundary } from '../../../../../../server/auth/browser-session-boundary';
import { errorResponse } from '../../../../../../server/auth/http-error-response';
import { forwardModerationJson, isPreviewProjection, isUuid, readModerationCsrf } from '../../../../../../server/moderation/listing-moderation-bff';

export const runtime = 'nodejs';

export async function GET(request: NextRequest,
  context: { params: Promise<{ listingId: string }> }): Promise<NextResponse> {
  const requestContext = createBffRequestContext();
  let stage: 'configuration' | 'internal_identity' = 'configuration';
  try {
    const boundary = readBrowserSessionBoundary(request, false, true);
    const { listingId } = await context.params;
    const params = new URL(request.url).searchParams;
    const version = params.get('version');
    if (!isUuid(listingId) || [...params.keys()].some(key => key !== 'version') ||
        params.getAll('version').length !== 1 || !version || !/^[1-9][0-9]{0,18}$/.test(version)) {
      return errorResponse(400, requestContext.requestId);
    }
    const csrfToken = readModerationCsrf(request);
    stage = 'internal_identity';
    return await forwardModerationJson({ context: requestContext, boundary,
      path: `/internal/moderation/listings/${listingId}/preview/read`,
      body: { credential: boundary.sessionCredential, csrfToken, origin: boundary.origin.origin, version },
      validate: value => isPreviewProjection(value, listingId) });
  } catch (error) {
    if (error instanceof BrowserSessionBoundaryError) return errorResponse(error.status, requestContext.requestId);
    logBffFailure(requestContext, stage, safeErrorType(error), undefined, 'bff.moderation.request.failed');
    return errorResponse(503, requestContext.requestId);
  }
}
