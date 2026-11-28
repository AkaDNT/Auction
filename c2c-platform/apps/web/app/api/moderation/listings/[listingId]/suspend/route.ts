import 'server-only';
import { NextResponse, type NextRequest } from 'next/server';
import { createBffRequestContext, logBffFailure, safeErrorType } from '../../../../../../server/auth/bff-failure-log';
import { BrowserSessionBoundaryError, readBrowserSessionBoundary } from '../../../../../../server/auth/browser-session-boundary';
import { errorResponse } from '../../../../../../server/auth/http-error-response';
import { forwardModerationJson, isSuspensionCommand, isSuspensionResult, isUuid, readModerationBody } from '../../../../../../server/moderation/listing-moderation-bff';

export const runtime = 'nodejs';

export async function POST(request: NextRequest,
  context: { params: Promise<{ listingId: string }> }): Promise<NextResponse> {
  const requestContext = createBffRequestContext();
  let stage: 'configuration' | 'internal_identity' = 'configuration';
  try {
    const boundary = readBrowserSessionBoundary(request, true);
    const { listingId } = await context.params;
    if (!isUuid(listingId)) return errorResponse(400, requestContext.requestId);
    const command = await readModerationBody(request);
    if (!isSuspensionCommand(command)) return errorResponse(400, requestContext.requestId);
    stage = 'internal_identity';
    return await forwardModerationJson({ context: requestContext, boundary,
      path: `/internal/moderation/listings/${listingId}/suspend`,
      body: { credential: boundary.sessionCredential, csrfToken: boundary.csrfToken,
        origin: boundary.origin.origin, idempotencyKey: boundary.idempotencyKey, command },
      validate: value => isSuspensionResult(value, listingId) });
  } catch (error) {
    if (error instanceof BrowserSessionBoundaryError) return errorResponse(error.status, requestContext.requestId);
    logBffFailure(requestContext, stage, safeErrorType(error), undefined, 'bff.moderation.request.failed');
    return errorResponse(503, requestContext.requestId);
  }
}
