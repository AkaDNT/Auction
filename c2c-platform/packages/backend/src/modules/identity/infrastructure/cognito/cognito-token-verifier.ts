import { JwtVerifier } from 'aws-jwt-verify';
import { validateCognitoJwtFields } from 'aws-jwt-verify/cognito-verifier';
import { SimpleJwksCache } from 'aws-jwt-verify/jwk';
import type { JwtPayload } from 'aws-jwt-verify/jwt-model';
import {
  JwtInvalidClaimError,
  JwtInvalidSignatureAlgorithmError,
  JwtInvalidSignatureError,
  JwtParseError,
  JwtWithoutValidKidError,
  KidNotFoundInJwksError,
} from 'aws-jwt-verify/error';

import {
  IdentityProviderUnavailableError,
  IdentityVerifierConfigurationError,
  InvalidIdentityTokenError,
} from '../../application/errors/identity-verification.errors';

import type {
  IdentityTokenVerifier,
  VerifiedExternalIdentity,
} from '../../application/ports/identity-token-verifier';

export type CognitoTokenVerifierConfig = {
  issuer: string;
  clientId: string;
  jwksUri: string;
  requiredScopes: string[];
  deploymentMode: 'local' | 'sandbox' | 'production';
};

type TokenVerifier = {
  verify(token: string): Promise<JwtPayload>;
};

export class CognitoTokenVerifier implements IdentityTokenVerifier {
  async verifyLocalStepUpPair(idToken: string, accessToken: string, nonce: string): Promise<{
    identity: VerifiedExternalIdentity; authenticationTimeSeconds: number;
  }> {
    if (this.config.deploymentMode !== 'local' && this.config.deploymentMode !== 'sandbox') {
      throw new IdentityVerifierConfigurationError();
    }
    const identity = await this.verifyPair(idToken, accessToken, nonce);
    // Decode only the exact immutable ID token which passed signature/nonce checks.
    const claims = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8')) as Record<string, unknown>;
    const hasTotpEvidence = Array.isArray(claims.amr) &&
      (claims.amr.includes('otp') || claims.amr.includes('mfa'));
    if (!Array.isArray(claims.amr) || claims.amr.length > 16 || !hasTotpEvidence ||
        claims.amr.some(value => typeof value !== 'string' || !value || value.length > 64) ||
        (this.config.deploymentMode === 'sandbox' && claims.acr !== 'urn:cognito:loa:4') ||
        typeof claims.auth_time !== 'number' || !Number.isSafeInteger(claims.auth_time) || claims.auth_time < 0) {
      throw new InvalidIdentityTokenError();
    }
    return { identity, authenticationTimeSeconds: claims.auth_time };
  }
  private readonly idVerifier: TokenVerifier;
  private readonly accessVerifier: TokenVerifier;

  constructor(private readonly config: CognitoTokenVerifierConfig) {
    validateConfiguration(config);

    const cache = new SimpleJwksCache({
      fetcher: {
        fetch: (uri: string) => fetchJwks(uri),
      },
    });
    const common = {
      issuer: config.issuer,
      jwksUri: config.jwksUri,
      graceSeconds: 30,
    };
    this.idVerifier = JwtVerifier.create(
      { ...common, audience: config.clientId },
      { jwksCache: cache },
    );
    this.accessVerifier = JwtVerifier.create(
      { ...common, audience: null },
      { jwksCache: cache },
    );
  }

  async verifyPair(idToken: string, accessToken: string, expectedNonce: string): Promise<VerifiedExternalIdentity> {
    if (!expectedNonce) throw new InvalidIdentityTokenError();
    return this.verifyWithSafeErrors(idToken, accessToken, expectedNonce);
  }

  private async verifyWithSafeErrors(idToken: string, accessToken: string, expectedNonce: string | undefined): Promise<VerifiedExternalIdentity> {
    try {
      return await this.verifyTokenPair(idToken, accessToken, expectedNonce);
    } catch (error) {
      if (error instanceof JwtParseError || error instanceof JwtInvalidClaimError ||
          error instanceof JwtInvalidSignatureError || error instanceof JwtInvalidSignatureAlgorithmError ||
          error instanceof JwtWithoutValidKidError || error instanceof KidNotFoundInJwksError) {
        throw new InvalidIdentityTokenError();
      }
      throw error;
    }
  }

  async verifyRefreshPair(idToken: string, accessToken: string, expectedSubject: string): Promise<VerifiedExternalIdentity> {
    if (!expectedSubject) throw new InvalidIdentityTokenError();
    const identity = await this.verifyWithSafeErrors(idToken, accessToken, undefined);
    if (identity.subject !== expectedSubject) throw new InvalidIdentityTokenError();
    return identity;
  }

  private async verifyTokenPair(idToken: string, accessToken: string, expectedNonce: string | undefined): Promise<VerifiedExternalIdentity> {
    const [id, access] = await Promise.all([
      this.idVerifier.verify(idToken),
      this.accessVerifier.verify(accessToken),
    ]);
    validateCognitoJwtFields(id, { tokenUse: 'id', clientId: this.config.clientId });
    validateCognitoJwtFields(access, { tokenUse: 'access', clientId: this.config.clientId });
    if (!Number.isSafeInteger(id.exp) || !Number.isSafeInteger(access.exp)) {
      throw new InvalidIdentityTokenError();
    }
    if ((expectedNonce !== undefined && id.nonce !== expectedNonce) || !id.sub || id.sub !== access.sub) {
      throw new InvalidIdentityTokenError();
    }
    if (typeof id.email_verified !== 'boolean') throw new InvalidIdentityTokenError();
    const scopes = typeof access.scope === 'string' ? access.scope.split(' ') : [];
    if (!this.config.requiredScopes.every((scope) => scopes.includes(scope))) throw new InvalidIdentityTokenError();
    const username = id['cognito:username'];
    if (username !== undefined && (typeof username !== 'string' || username.length === 0 ||
        username.length > 128 || /[\s\p{Cc}]/u.test(username))) throw new InvalidIdentityTokenError();
    return { provider: this.config.issuer, subject: id.sub, emailVerified: id.email_verified,
      ...(typeof username === 'string' ? { providerUsername: username } : {}) };
  }
}

async function fetchJwks(uri: string): Promise<ArrayBuffer> {
  try {
    const response = await fetch(uri, {
      signal: AbortSignal.timeout(2000),
      redirect: 'error',
    });
    if (!response.ok) {
      throw new IdentityProviderUnavailableError();
    }
    return await response.arrayBuffer();
  } catch (error) {
    if (error instanceof TypeError || error instanceof DOMException) {
      throw new IdentityProviderUnavailableError();
    }
    throw error;
  }
}

function validateConfiguration(config: CognitoTokenVerifierConfig): void {
  if (!['local', 'sandbox', 'production'].includes(config.deploymentMode) ||
      !config.clientId.trim() || config.requiredScopes.length === 0 ||
      config.requiredScopes.some((scope) => !scope.trim())) {
    throw new IdentityVerifierConfigurationError();
  }

  const issuer = parseUrl(config.issuer);
  const jwks = parseUrl(config.jwksUri);
  const isCognitoIssuer = issuer.protocol === 'https:' &&
    /^cognito-idp\.[a-z0-9-]+\.amazonaws\.com(?:\.cn)?$/.test(issuer.hostname) &&
    issuer.pathname !== '/' && !issuer.search && !issuer.hash;

  if (!isCognitoIssuer || issuer.username || issuer.password ||
      jwks.username || jwks.password || jwks.search || jwks.hash) {
    throw new IdentityVerifierConfigurationError();
  }

  const expectedJwksUri = `${config.issuer.replace(/\/$/, '')}/.well-known/jwks.json`;
  if (config.deploymentMode === 'production' || config.deploymentMode === 'sandbox') {
    if (jwks.protocol !== 'https:' || config.jwksUri !== expectedJwksUri) {
      throw new IdentityVerifierConfigurationError();
    }
    return;
  }

  const isLoopback = jwks.hostname === '127.0.0.1' ||
    jwks.hostname === 'localhost' || jwks.hostname === '[::1]';
  if (jwks.protocol !== 'https:' && !(jwks.protocol === 'http:' && isLoopback)) {
    throw new IdentityVerifierConfigurationError();
  }
}

function parseUrl(value: string): URL {
  try {
    return new URL(value);
  } catch {
    throw new IdentityVerifierConfigurationError();
  }
}
