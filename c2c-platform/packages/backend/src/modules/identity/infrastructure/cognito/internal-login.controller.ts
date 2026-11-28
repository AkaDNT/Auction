import { BadRequestException, Body, Controller, ForbiddenException, Header, HttpCode, Post, ServiceUnavailableException, UnauthorizedException, UseFilters, UseGuards } from '@nestjs/common';
import { SafeHttpErrorFilter } from '../../../../infrastructure/http/safe-http-error.filter';
import { CompleteLoginCallback } from './complete-login-callback';
import { LocalServiceGuard } from '../local-service.guard';
import { parseLoginCallback } from '../../application/parse-login-callback';
import { InvalidLoginAttemptError } from '../../application/errors/login-attempt.errors';
import { IdentityProviderUnavailableError, InvalidIdentityTokenError } from '../../application/errors/identity-verification.errors';
import { IdentityAccountNotActiveError } from '../../application/errors/identity-account.errors';
import { StartLoginAttempt } from './start-login-attempt';
import { ReadAuthenticatedSession } from './read-authenticated-session';
import { InvalidSessionError, SessionRefreshInProgressError, SessionSignOutInProgressError } from '../../application/errors/session.errors';
import { VerifySessionMutation } from '../database/verify-session-mutation';
import { InvalidSessionCsrfError } from '../../application/errors/session-csrf.errors';
import { RequestProviderSignOut } from '../database/request-provider-sign-out';
import { CompleteLocalStepUp } from './complete-local-step-up';
import { StartLocalStepUp } from './start-local-step-up';
import { RecordSessionActivity } from '../database/record-session-activity';
import { BeginTotpEnrollment, CompleteTotpEnrollment } from '../../application/enroll-totp';
import { TotpAlreadyEnrolledError, TotpCodeRejectedError } from '../../application/errors/totp-enrollment.errors';
import { ConflictException } from '@nestjs/common';

@Controller('internal/identity')
@UseGuards(LocalServiceGuard)
@UseFilters(SafeHttpErrorFilter)
export class InternalLoginController {
  constructor(private readonly callback: CompleteLoginCallback, private readonly start: StartLoginAttempt,
    private readonly sessions: ReadAuthenticatedSession, private readonly csrf: VerifySessionMutation,
    private readonly signOut: RequestProviderSignOut, private readonly stepUp: CompleteLocalStepUp,
    private readonly stepUpStart: StartLocalStepUp, private readonly activity: RecordSessionActivity,
    private readonly beginTotp: BeginTotpEnrollment, private readonly completeTotp: CompleteTotpEnrollment) {}
  @Post('mfa/totp/enrollment')
  @Header('Cache-Control', 'no-store')
  async startTotpEnrollment(@Body() body: unknown) {
    const input = this.parseTotpEnvelope(body, false);
    try { return await this.beginTotp.execute(input.credential, input.origin, input.csrfToken); }
    catch (error) { this.rethrowHttpError(error); }
  }
  @Post('mfa/totp/enrollment/verify')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async verifyTotpEnrollment(@Body() body: unknown) {
    const input = this.parseTotpEnvelope(body, true);
    try { return await this.completeTotp.execute(input.credential, input.origin, input.csrfToken, input.userCode!); }
    catch (error) { this.rethrowHttpError(error); }
  }
  @Post('session/activity')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  async recordActivity(@Body() body: unknown) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 4 ||
        !('credential' in body) || typeof body.credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.credential) ||
        !('csrfToken' in body) || typeof body.csrfToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.csrfToken) ||
        !('origin' in body) || typeof body.origin !== 'string' || body.origin.length > 2048 ||
        !('source' in body) || (body.source !== 'USER_ACTION' && body.source !== 'CONTINUE')) throw new BadRequestException();
    try {
      await this.sessions.execute(body.credential);
      await this.csrf.execute(body.credential, body.origin, body.csrfToken);
      await this.activity.execute(body.credential, body.source);
    } catch (error) { this.rethrowHttpError(error); }
  }
  @Post('step-up/attempts')
  @Header('Cache-Control', 'no-store')
  async startStepUp(@Body() body: unknown) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 4 ||
        !('credential' in body) || typeof body.credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.credential) ||
        !('binding' in body) || typeof body.binding !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.binding) ||
        !('csrfToken' in body) || typeof body.csrfToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.csrfToken) ||
        !('origin' in body) || typeof body.origin !== 'string' || body.origin.length > 2048) throw new BadRequestException();
    try { return await this.stepUpStart.execute(body.credential, body.origin, body.csrfToken, body.binding); }
    catch (error) { this.rethrowHttpError(error); }
  }
  @Post('step-up/callback')
  @Header('Cache-Control', 'no-store')
  async completeStepUp(@Body() body: unknown) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 4 ||
        !('state' in body) || typeof body.state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.state) ||
        !('binding' in body) || typeof body.binding !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.binding) ||
        !('credential' in body) || typeof body.credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.credential) ||
        !('code' in body) || typeof body.code !== 'string' || !body.code || body.code.length > 8192) throw new BadRequestException();
    try { return await this.stepUp.execute(body.state, body.binding, body.credential, body.code); }
    catch (error) { this.rethrowHttpError(error); }
  }
  @Post('logout')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  async logout(@Body() body: unknown) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 4 ||
        !('credential' in body) || typeof body.credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.credential) ||
        !('csrfToken' in body) || typeof body.csrfToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.csrfToken) ||
        !('origin' in body) || typeof body.origin !== 'string' || body.origin.length > 2048 ||
        !('scope' in body) || (body.scope !== 'CURRENT' && body.scope !== 'ALL')) throw new BadRequestException();
    try {
      const result = await this.signOut.execute(body.credential, body.origin, body.csrfToken, body.scope);
      return { ...result, localRevoked: true as const };
    } catch (error) { this.rethrowHttpError(error); }
  }
  @Post('session/csrf')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async verifyCsrf(@Body() body: unknown) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 3 ||
        !('credential' in body) || typeof body.credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.credential) ||
        !('csrfToken' in body) || typeof body.csrfToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.csrfToken) ||
        !('origin' in body) || typeof body.origin !== 'string' || body.origin.length > 2048) throw new BadRequestException();
    try {
      await this.sessions.execute(body.credential);
      await this.csrf.execute(body.credential, body.origin, body.csrfToken);
      return { valid: true as const };
    } catch (error) { this.rethrowHttpError(error); }
  }
  @Post('session')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async readSession(@Body() body: unknown) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 ||
        !('credential' in body) || typeof body.credential !== 'string' ||
        !/^[A-Za-z0-9_-]{43}$/.test(body.credential)) throw new BadRequestException();
    try { return await this.sessions.execute(body.credential); }
    catch (error) { this.rethrowHttpError(error); }
  }
  @Post('login-attempts')
  @Header('Cache-Control', 'no-store')
  startLogin(@Body() body: unknown) {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).length !== 1 || !('binding' in body) ||
        typeof body.binding !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.binding)) {
      throw new BadRequestException();
    }
    return this.start.execute(body.binding);
  }
  @Post('callback')
  @Header('Cache-Control', 'no-store')
  async complete(@Body() body: unknown) {
    let input;
    try { input = parseLoginCallback(body); }
    catch { throw new BadRequestException('Login callback input is invalid.'); }
    try {
      return await this.callback.execute(input.state, input.binding, input.code);
    } catch (error) {
      this.rethrowHttpError(error);
    }
  }
  private rethrowHttpError(error: unknown): never {
    if (error instanceof InvalidLoginAttemptError || error instanceof InvalidIdentityTokenError ||
        error instanceof InvalidSessionError) throw new UnauthorizedException();
    if (error instanceof IdentityProviderUnavailableError || error instanceof SessionRefreshInProgressError ||
        error instanceof SessionSignOutInProgressError) {
      throw new ServiceUnavailableException(undefined, { cause: error });
    }
    if (error instanceof IdentityAccountNotActiveError || error instanceof InvalidSessionCsrfError) throw new ForbiddenException();
    if (error instanceof TotpCodeRejectedError) throw new BadRequestException();
    if (error instanceof TotpAlreadyEnrolledError) throw new ConflictException();
    throw error;
  }
  private parseTotpEnvelope(body: unknown, withCode: boolean) {
    const expected = withCode ? 4 : 3;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== expected ||
        !('credential' in body) || typeof body.credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.credential) ||
        !('csrfToken' in body) || typeof body.csrfToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.csrfToken) ||
        !('origin' in body) || typeof body.origin !== 'string' || body.origin.length > 2048 ||
        (withCode && (!('userCode' in body) || typeof body.userCode !== 'string' || !/^\d{6}$/.test(body.userCode)))) {
      throw new BadRequestException();
    }
    return body as { credential: string; csrfToken: string; origin: string; userCode?: string };
  }
}
