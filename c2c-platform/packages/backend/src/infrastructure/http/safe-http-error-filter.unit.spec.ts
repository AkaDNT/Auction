import { ArgumentsHost, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { IdentityProviderUnavailableError } from '../../modules/identity/application/errors/identity-verification.errors';
import { SafeHttpErrorFilter } from './safe-http-error.filter';

describe('SafeHttpErrorFilter', () => {
  it('logs safe failure metadata while keeping exception details out of the response and log', () => {
    const output: string[] = [];
    const logger = jest.spyOn(Logger.prototype, 'error').mockImplementation((message) => output.push(String(message)));
    const originalError = new Error('sensitive provider token and SQL detail');
    const response = {
      headers: {} as Record<string, string>,
      statusCode: 0,
      body: undefined as unknown,
      setHeader(name: string, value: string) { this.headers[name] = value; },
      status(value: number) { this.statusCode = value; return this; },
      json(value: unknown) { this.body = value; },
    };
    const host = { switchToHttp: () => ({ getRequest: () => ({ headers: {} }), getResponse: () => response }) } as unknown as ArgumentsHost;

    new SafeHttpErrorFilter().catch(originalError, host);

    expect(response.statusCode).toBe(500);
    expect(response.headers['x-request-id']).toBe((response.body as { requestId: string }).requestId);
    expect(response.body).toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(output).toHaveLength(1);
    const record = JSON.parse(output[0]);
    expect(record).toMatchObject({ event: 'http.request.failed', status: 500,
      errorType: 'Error', requestId: expect.any(String) });
    expect(JSON.stringify([response.body, record])).not.toContain('sensitive provider token and SQL detail');
    logger.mockRestore();
  });
  it('logs the safe cause type for a translated service-unavailable error', () => {
    const output: string[] = [];
    const logger = jest.spyOn(Logger.prototype, 'error').mockImplementation((message) => output.push(String(message)));
    const response = {
      setHeader: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn(),
    };
    const host = { switchToHttp: () => ({ getRequest: () => ({ headers: {} }), getResponse: () => response }) } as unknown as ArgumentsHost;

    new SafeHttpErrorFilter().catch(new ServiceUnavailableException(undefined, {
      cause: new IdentityProviderUnavailableError(),
    }), host);

    expect(JSON.parse(output[0])).toMatchObject({
      status: 503,
      errorType: 'ServiceUnavailableException',
      causeType: 'IdentityProviderUnavailableError',
    });
    expect(output[0]).not.toContain('Identity provider is unavailable.');
    logger.mockRestore();
  });

  it('serializes resource concealment as a safe 404 response', () => {
    const logger = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const response = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
    const host = ({ switchToHttp: () => ({ getRequest: () => ({ headers: {} }), getResponse: () => response }) }) as unknown as ArgumentsHost;
    new SafeHttpErrorFilter().catch(new NotFoundException('private listing detail'), host);
    expect(response.status).toHaveBeenCalledWith(404);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(JSON.stringify(response.json.mock.calls)).not.toContain('private listing detail');
    logger.mockRestore();
  });
});
