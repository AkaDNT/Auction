import { randomUUID } from 'node:crypto';
import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import { IdentityTokenCipherFailure } from '../../modules/identity/application/errors/identity-token-cipher.errors';

type JsonResponse = {
  setHeader(name: string, value: string): void;
  status(status: number): JsonResponse;
  json(body: unknown): void;
};

type HttpRequest = {
  headers?: Record<string, unknown>;
};

/** Express response boundary: never serialize exception messages or request input. */
@Catch()
export class SafeHttpErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger(SafeHttpErrorFilter.name);

  catch(error: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<JsonResponse>();
    const request = host.switchToHttp().getRequest<HttpRequest>();
    const status = error instanceof HttpException ? error.getStatus() : 500;
    const safeErrors: Record<number, { code: string; message: string }> = {
      400: { code: 'VALIDATION_ERROR', message: 'Request input is invalid.' },
      401: { code: 'UNAUTHORIZED', message: 'Authentication is required.' },
      403: { code: 'FORBIDDEN', message: 'Access is not permitted.' },
      404: { code: 'NOT_FOUND', message: 'The requested resource was not found.' },
      409: { code: 'CONFLICT', message: 'The command conflicts with current state.' },
      503: { code: 'SERVICE_UNAVAILABLE', message: 'Service is temporarily unavailable.' },
    };
    const safe = safeErrors[status];
    const incomingRequestId = request?.headers?.['x-request-id'];
    const requestId = typeof incomingRequestId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(incomingRequestId)
      ? incomingRequestId
      : randomUUID();
    const cipherFailure = error instanceof IdentityTokenCipherFailure ? error : undefined;
    const causeType = error instanceof Error && error.cause instanceof Error
      ? error.cause.constructor.name
      : undefined;
    const record = JSON.stringify({ level: status >= 500 ? 'error' : 'warn',
      event: status >= 500 ? 'http.request.failed' : 'http.request.rejected', requestId,
      status: safe ? status : 500, errorType: error instanceof Error ? error.constructor.name : 'UnknownError',
      ...(causeType ? { causeType } : {}),
      ...(cipherFailure ? { dependency: cipherFailure.dependency, stage: cipherFailure.operation,
        durationMs: cipherFailure.durationMs } : {}) });
    if (status >= 500) this.logger.error(record);
    else this.logger.warn(record);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('x-request-id', requestId);
    response.status(safe ? status : 500).json({
      ...(safe ?? { code: 'INTERNAL_ERROR', message: 'An internal error occurred.' }),
      requestId,
    });
  }
}
