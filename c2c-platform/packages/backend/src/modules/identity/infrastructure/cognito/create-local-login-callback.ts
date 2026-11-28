import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { createIdentityAwsCredentialsProvider, type IdentityAwsCredentialsProvider } from '../../../../infrastructure/aws/identity-aws-credentials';
import { CompleteLoginCallback } from './complete-login-callback';
import { LocalTokenCipher } from '../crypto/local-token-cipher';
import type { TokenCipher } from '../../application/ports/token-cipher';
import { ResolveLoginAttempt } from '../database/resolve-login-attempt';
import { ConsumeLoginAttempt } from '../database/consume-login-attempt';
import { CognitoRefreshClient } from './cognito-refresh-client';
import { CognitoTokenVerifier } from './cognito-token-verifier';
import { ExchangeIdentitySession } from '../../application/exchange-identity-session';
import { ResolveIdentityAccount } from '../../application/use-cases/resolve-identity-account';
import { PostgresIdentityAccountRepository } from '../database/postgres-identity-account-repository';
import { CreateUserSession } from '../database/create-user-session';
import { StoreLoginAttempt } from '../database/store-login-attempt';
import { StartLoginAttempt } from './start-login-attempt';
import { ReadActiveSession } from '../database/read-active-session';
import { ReadAuthenticatedSession } from './read-authenticated-session';
import { RefreshUserSession } from '../../application/refresh-user-session';
import { ReadRefreshBundle } from '../database/read-refresh-bundle';
import { ClaimRefreshLease } from '../database/claim-refresh-lease';
import { CompleteRefreshLease } from '../database/complete-refresh-lease';
import { InvalidateEmailVerification } from '../database/invalidate-email-verification';
import { PostgresPermissionReader } from '../database/postgres-permission-reader';
import { CognitoSignOutClient } from './cognito-sign-out-client';
import { DispatchProviderSignOuts } from './dispatch-provider-sign-outs';
import { DeliverProviderSignOut } from './deliver-provider-sign-out';
import { ProviderSignOutDelivery } from '../database/provider-sign-out-delivery';
import { ReadSignOutBundle } from '../database/read-sign-out-bundle';
import { CompleteLocalStepUp } from './complete-local-step-up';
import { ConsumeStepUpAttempt } from '../database/consume-step-up-attempt';
import { ActivatePrivilegedSession } from '../database/activate-privileged-session';
import { StartLocalStepUp } from './start-local-step-up';
import { StoreStepUpAttempt } from '../database/store-step-up-attempt';
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { CognitoTotpEnrollmentClient } from './cognito-totp-enrollment-client';
import { AuthenticatedProviderSession } from './authenticated-provider-session';
import { VerifySessionMutation } from '../database/verify-session-mutation';

export function createLocalStepUpStart(uow: TypeOrmUnitOfWork, env: NodeJS.ProcessEnv,
  cipher: TokenCipher = localCipher(env), mode: 'local' | 'sandbox' = 'local'): StartLocalStepUp {
  const redirect = new URL('/api/auth/step-up/callback', requiredValue(env, 'COGNITO_REDIRECT_URI'));
  return new StartLocalStepUp(new StoreStepUpAttempt(uow, cipher, redirect.origin),
    requiredValue(env, 'COGNITO_TOKEN_ENDPOINT'), requiredValue(env, 'COGNITO_CLIENT_ID'), redirect.href, mode);
}

export function createLocalStepUpCallback(uow: TypeOrmUnitOfWork, env: NodeJS.ProcessEnv,
  cipher: TokenCipher = localCipher(env), mode: 'local' | 'sandbox' = 'local'): CompleteLocalStepUp {
  const verifier = new CognitoTokenVerifier({ issuer: requiredValue(env, 'COGNITO_ISSUER'),
    clientId: requiredValue(env, 'COGNITO_CLIENT_ID'), jwksUri: requiredValue(env, 'COGNITO_JWKS_URI'),
    requiredScopes: ['openid'], deploymentMode: mode });
  const redirect = new URL('/api/auth/step-up/callback', requiredValue(env, 'COGNITO_REDIRECT_URI')).href;
  return new CompleteLocalStepUp(new ConsumeStepUpAttempt(uow), cipher,
    new CognitoRefreshClient(requiredValue(env, 'COGNITO_TOKEN_ENDPOINT'), requiredValue(env, 'COGNITO_CLIENT_ID'), mode),
    verifier, new ActivatePrivilegedSession(uow, cipher, mode), redirect, new ReadActiveSession(uow));
}

export function createLocalSignOutDispatcher(uow: TypeOrmUnitOfWork, env: NodeJS.ProcessEnv,
  cipher: TokenCipher = localCipher(env), mode: 'local' | 'sandbox' = 'local',
  credentials?: IdentityAwsCredentialsProvider) {
  const issuer = requiredValue(env, 'COGNITO_ISSUER');
  const parsed = new URL(issuer);
  const match = /^cognito-idp\.([a-z0-9-]+)\.amazonaws\.com$/.exec(parsed.hostname);
  const pool = parsed.pathname.slice(1);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash ||
      !match || !pool || pool.includes('/')) throw new Error('Local sign-out issuer configuration is invalid.');
  const baseConfig = { region: match[1], userPoolId: pool, clientId: requiredValue(env, 'COGNITO_CLIENT_ID') };
  const clientConfig = mode === 'local'
    ? { ...baseConfig, deploymentMode: 'local' as const,
      endpoint: requiredValue(env, 'COGNITO_SIGN_OUT_ENDPOINT') }
    : { ...baseConfig, deploymentMode: 'sandbox' as const,
      awsProfile: requiredValue(env, 'IDENTITY_AWS_PROFILE'),
      awsMfaSerial: requiredValue(env, 'IDENTITY_AWS_MFA_SERIAL') };
  const sharedCredentials = mode === 'sandbox' ? credentials ?? createIdentityAwsCredentialsProvider(
    requiredValue(env, 'IDENTITY_AWS_PROFILE'), requiredValue(env, 'IDENTITY_AWS_MFA_SERIAL')) : undefined;
  const client = new CognitoSignOutClient(clientConfig, sharedCredentials);
  return { dispatcher: new DispatchProviderSignOuts(uow,
    new DeliverProviderSignOut(new ProviderSignOutDelivery(uow), new ReadSignOutBundle(uow, cipher), client, issuer,
      async () => { if (sharedCredentials) await sharedCredentials(); })),
  close: () => client.destroy() };
}

export function createLocalLoginCallback(uow: TypeOrmUnitOfWork, env: NodeJS.ProcessEnv,
  cipher: TokenCipher = localCipher(env), mode: 'local' | 'sandbox' = 'local'): CompleteLoginCallback {
  const required = (name: string) => requiredValue(env, name);
  const verifier = new CognitoTokenVerifier({ issuer: required('COGNITO_ISSUER'),
    clientId: required('COGNITO_CLIENT_ID'), jwksUri: required('COGNITO_JWKS_URI'),
    requiredScopes: ['openid'], deploymentMode: mode });
  return new CompleteLoginCallback(new ResolveLoginAttempt(new ConsumeLoginAttempt(uow), cipher),
    new CognitoRefreshClient(required('COGNITO_TOKEN_ENDPOINT'), required('COGNITO_CLIENT_ID'), mode),
    new ExchangeIdentitySession(verifier, new ResolveIdentityAccount(new PostgresIdentityAccountRepository(uow)),
      new CreateUserSession(uow, cipher)), required('COGNITO_REDIRECT_URI'), new ReadActiveSession(uow));
}

export function createLocalLoginAttempt(uow: TypeOrmUnitOfWork, env: NodeJS.ProcessEnv,
  cipher: TokenCipher = localCipher(env)): StartLoginAttempt {
  return new StartLoginAttempt(new StoreLoginAttempt(uow, cipher),
    requiredValue(env, 'COGNITO_TOKEN_ENDPOINT'), requiredValue(env, 'COGNITO_CLIENT_ID'),
    requiredValue(env, 'COGNITO_REDIRECT_URI'));
}

export function createLocalSessionReader(uow: TypeOrmUnitOfWork, env: NodeJS.ProcessEnv,
  cipher: TokenCipher = localCipher(env), mode: 'local' | 'sandbox' = 'local'): ReadAuthenticatedSession {
  const bundles = new ReadRefreshBundle(uow, cipher);
  const verifier = new CognitoTokenVerifier({ issuer: requiredValue(env, 'COGNITO_ISSUER'),
    clientId: requiredValue(env, 'COGNITO_CLIENT_ID'), jwksUri: requiredValue(env, 'COGNITO_JWKS_URI'),
    requiredScopes: ['openid'], deploymentMode: mode });
  const client = new CognitoRefreshClient(requiredValue(env, 'COGNITO_TOKEN_ENDPOINT'),
    requiredValue(env, 'COGNITO_CLIENT_ID'), mode);
  return new ReadAuthenticatedSession(new ReadActiveSession(uow),
    new RefreshUserSession(new ClaimRefreshLease(uow), bundles, client, verifier,
      new CompleteRefreshLease(uow, cipher), new InvalidateEmailVerification(uow)),
    bundles, verifier, uow, new PostgresPermissionReader());
}

export function createTotpEnrollmentComposition(uow: TypeOrmUnitOfWork, env: NodeJS.ProcessEnv,
  cipher: TokenCipher = localCipher(env), mode: 'local' | 'sandbox' = 'local') {
  const issuer = new URL(requiredValue(env, 'COGNITO_ISSUER'));
  const region = /^cognito-idp\.([a-z0-9-]+)\.amazonaws\.com$/.exec(issuer.hostname)?.[1];
  if (!region) throw new Error('Cognito issuer configuration is invalid.');
  const provider = new CognitoTotpEnrollmentClient(new CognitoIdentityProviderClient({
    region, maxAttempts: 2,
    ...(mode === 'local' && env.COGNITO_API_ENDPOINT?.trim()
      ? { endpoint: env.COGNITO_API_ENDPOINT.trim() } : {}),
  }));
  const sessions = new ReadActiveSession(uow);
  const bundles = new ReadRefreshBundle(uow, cipher);
  const authenticated = createLocalSessionReader(uow, env, cipher, mode);
  const origin = new URL(requiredValue(env, 'COGNITO_REDIRECT_URI')).origin;
  return { provider, session: new AuthenticatedProviderSession(
    new VerifySessionMutation(uow, origin), authenticated, sessions, bundles) };
}

function requiredValue(env: NodeJS.ProcessEnv, name: string): string {
  if (!env[name]?.trim()) throw new Error('Local identity configuration is incomplete.');
  return env[name]!;
}

function localCipher(env: NodeJS.ProcessEnv): LocalTokenCipher {
  if (env.IDENTITY_MODE !== 'local') throw new Error('Local identity composition is disabled.');
  const encodedKey = requiredValue(env, 'IDENTITY_LOCAL_KEY');
  const key = Buffer.from(encodedKey, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encodedKey) throw new Error('Local identity key is invalid.');
  return new LocalTokenCipher(new Map([[1, key]]), 1, 'local');
}
