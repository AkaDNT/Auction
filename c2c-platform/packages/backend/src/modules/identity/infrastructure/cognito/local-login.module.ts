import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../../../infrastructure/database/database.module';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { CompleteLoginCallback } from './complete-login-callback';
import { createLocalLoginAttempt, createLocalLoginCallback, createLocalSessionReader, createLocalStepUpCallback, createLocalStepUpStart } from './create-local-login-callback';
import { StartLocalStepUp } from './start-local-step-up';
import { CompleteLocalStepUp } from './complete-local-step-up';
import { ReadAuthenticatedSession } from './read-authenticated-session';
import { StartLoginAttempt } from './start-login-attempt';
import { LocalServiceAuthModule } from '../local-service-auth.module';
import { InternalLoginController } from './internal-login.controller';
import { VerifySessionMutation } from '../database/verify-session-mutation';
import { RequestProviderSignOut } from '../database/request-provider-sign-out';
import { RecordSessionActivity } from '../database/record-session-activity';
import { IdentityTokenCipherProvider } from '../crypto/identity-token-cipher.provider';
import { assertSandboxProviderConfig } from './sandbox-provider-config';
import { BeginTotpEnrollment, CompleteTotpEnrollment } from '../../application/enroll-totp';
import { AuthenticatedProviderSession } from './authenticated-provider-session';
import { CognitoTotpEnrollmentClient } from './cognito-totp-enrollment-client';
import { createTotpEnrollmentComposition } from './create-local-login-callback';

function sandboxMode(): 'local' | 'sandbox' {
  const mode = process.env.IDENTITY_MODE;
  if (mode !== 'local' && mode !== 'sandbox') throw new Error('Identity runtime mode is invalid.');
  if (mode === 'sandbox') assertSandboxProviderConfig(process.env);
  return mode;
}

const TOTP_ENROLLMENT_COMPOSITION = Symbol('TOTP_ENROLLMENT_COMPOSITION');
type TotpEnrollmentComposition = ReturnType<typeof createTotpEnrollmentComposition>;

@Module({
  imports: [DatabaseModule, LocalServiceAuthModule],
  controllers: [InternalLoginController],
  providers: [{ provide: IdentityTokenCipherProvider,
    useFactory: () => new IdentityTokenCipherProvider(process.env) },
    { provide: StartLocalStepUp, inject: [TypeOrmUnitOfWork, IdentityTokenCipherProvider],
    useFactory: (uow: TypeOrmUnitOfWork, cipher: IdentityTokenCipherProvider) =>
      createLocalStepUpStart(uow, process.env, cipher, sandboxMode()) },
    { provide: CompleteLocalStepUp, inject: [TypeOrmUnitOfWork, IdentityTokenCipherProvider],
    useFactory: (uow: TypeOrmUnitOfWork, cipher: IdentityTokenCipherProvider) =>
      createLocalStepUpCallback(uow, process.env, cipher, sandboxMode()) },
    { provide: RecordSessionActivity, inject: [TypeOrmUnitOfWork],
    useFactory: (uow: TypeOrmUnitOfWork) => new RecordSessionActivity(uow) },
    { provide: RequestProviderSignOut, inject: [TypeOrmUnitOfWork],
    useFactory: (uow: TypeOrmUnitOfWork) => new RequestProviderSignOut(uow,
      new URL(process.env.COGNITO_REDIRECT_URI ?? '').origin) },
    { provide: VerifySessionMutation, inject: [TypeOrmUnitOfWork],
    useFactory: (uow: TypeOrmUnitOfWork) => new VerifySessionMutation(uow,
      new URL(process.env.COGNITO_REDIRECT_URI ?? '').origin) },
    { provide: ReadAuthenticatedSession, inject: [TypeOrmUnitOfWork, IdentityTokenCipherProvider],
    useFactory: (uow: TypeOrmUnitOfWork, cipher: IdentityTokenCipherProvider) =>
      createLocalSessionReader(uow, process.env, cipher, sandboxMode()) },
    { provide: StartLoginAttempt, inject: [TypeOrmUnitOfWork, IdentityTokenCipherProvider],
    useFactory: (uow: TypeOrmUnitOfWork, cipher: IdentityTokenCipherProvider) =>
      createLocalLoginAttempt(uow, process.env, cipher) },
    { provide: CompleteLoginCallback, inject: [TypeOrmUnitOfWork, IdentityTokenCipherProvider],
    useFactory: (uow: TypeOrmUnitOfWork, cipher: IdentityTokenCipherProvider) =>
      createLocalLoginCallback(uow, process.env, cipher, sandboxMode()) },
    { provide: TOTP_ENROLLMENT_COMPOSITION, inject: [TypeOrmUnitOfWork, IdentityTokenCipherProvider],
    useFactory: (uow: TypeOrmUnitOfWork, cipher: IdentityTokenCipherProvider) =>
      createTotpEnrollmentComposition(uow, process.env, cipher, sandboxMode()) },
    { provide: CognitoTotpEnrollmentClient, inject: [TOTP_ENROLLMENT_COMPOSITION],
    useFactory: (composition: TotpEnrollmentComposition) => composition.provider },
    { provide: AuthenticatedProviderSession, inject: [TOTP_ENROLLMENT_COMPOSITION],
    useFactory: (composition: TotpEnrollmentComposition) => composition.session },
    { provide: BeginTotpEnrollment, inject: [AuthenticatedProviderSession, CognitoTotpEnrollmentClient],
    useFactory: (session: AuthenticatedProviderSession, provider: CognitoTotpEnrollmentClient) =>
      new BeginTotpEnrollment(session, provider) },
    { provide: CompleteTotpEnrollment, inject: [AuthenticatedProviderSession, CognitoTotpEnrollmentClient],
    useFactory: (session: AuthenticatedProviderSession, provider: CognitoTotpEnrollmentClient) =>
      new CompleteTotpEnrollment(session, provider) }],
  exports: [CompleteLoginCallback, ReadAuthenticatedSession],
})
export class LocalLoginModule {}
