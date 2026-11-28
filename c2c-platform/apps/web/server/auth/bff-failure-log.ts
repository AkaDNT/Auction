import 'server-only';
import { randomUUID } from 'node:crypto';

export type BffRequestContext = { requestId: string; startedAt: number };
export type BffFailureStage = 'configuration' | 'internal_identity' | 'internal_response';
export type BffFailureEvent = 'bff.auth.request.failed' | 'bff.seller.request.failed' |
  'bff.moderation.request.failed' | 'bff.listing.request.failed';

export function createBffRequestContext(): BffRequestContext {
  return { requestId: randomUUID(), startedAt: Date.now() };
}

export function logBffFailure(
  context: BffRequestContext,
  stage: BffFailureStage,
  errorType: string,
  upstreamStatus?: number,
  event: BffFailureEvent = 'bff.auth.request.failed',
): void {
  console.error(JSON.stringify({
    level: 'error',
    event,
    requestId: context.requestId,
    stage,
    dependency: stage === 'configuration' ? 'identity_configuration' : 'internal_identity',
    durationMs: Math.max(0, Date.now() - context.startedAt),
    status: 503,
    errorCode: 'SERVICE_UNAVAILABLE',
    errorType: /^[A-Za-z][A-Za-z0-9]*$/.test(errorType) ? errorType : 'UnknownError',
    ...(upstreamStatus === undefined ? {} : { upstreamStatus }),
  }));
}

export function safeErrorType(error: unknown): string {
  return error instanceof Error && /^[A-Za-z][A-Za-z0-9]*$/.test(error.constructor.name)
    ? error.constructor.name : 'UnknownError';
}
