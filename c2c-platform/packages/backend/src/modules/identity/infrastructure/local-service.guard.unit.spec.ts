import { randomBytes } from 'node:crypto';
import type { ExecutionContext } from '@nestjs/common';
import { UnauthorizedException } from '@nestjs/common';
import { LocalServiceAuth } from './local-service-auth';
import { LocalServiceGuard } from './local-service.guard';

describe('Internal HTTP service guard', () => {
  const credential = randomBytes(32).toString('base64url');
  const guard = new LocalServiceGuard(new LocalServiceAuth(credential, 'local'));
  function context(value: unknown): ExecutionContext {
    return { switchToHttp: () => ({ getRequest: () => ({ headers: { 'x-internal-service-credential': value } }) }) } as ExecutionContext;
  }
  it('allows the configured service credential', () => {
    expect(guard.canActivate(context(credential))).toBe(true);
  });
  it.each([undefined, 'wrong', [credential]])('rejects missing or spoofed credentials', (value) => {
    expect(() => guard.canActivate(context(value))).toThrow(UnauthorizedException);
  });
});
