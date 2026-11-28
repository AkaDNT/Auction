import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  CognitoTokenVerifier,
  type CognitoTokenVerifierConfig,
} from './cognito-token-verifier';

describe('Cognito token pair verification with signed JWKS', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rotatedKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const issuer = 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture';
  let server: Server;
  let verifier: CognitoTokenVerifier;
  let responseStatus = 200;
  let jwksRequestCount = 0;
  let jwksKeys: Record<string, unknown>[];

  function createVerifier(): CognitoTokenVerifier {
    return new CognitoTokenVerifier({
      issuer,
      clientId: 'fixture-client',
      jwksUri: `http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks`,
      requiredScopes: ['openid'],
      deploymentMode: 'local',
    });
  }

  function token(
    claims: Record<string, unknown>,
    signingKey = privateKey,
    kid = 'fixture-key',
  ): string {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({
      iss: issuer, sub: 'fixture-subject', exp: Math.floor(Date.now() / 1000) + 900,
      ...claims,
    })).toString('base64url');
    const input = `${header}.${payload}`;
    return `${input}.${sign('RSA-SHA256', Buffer.from(input), signingKey).toString('base64url')}`;
  }

  beforeAll(async () => {
    server = createServer((_request, response) => {
      jwksRequestCount += 1;
      response.statusCode = responseStatus;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ keys: jwksKeys }));
    });
    jwksKeys = [{
      ...publicKey.export({ format: 'jwk' }),
      kid: 'fixture-key',
      alg: 'RS256',
      use: 'sig',
    }];
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  beforeEach(() => {
    verifier = createVerifier();
  });
  it('reads local MFA evidence only from the exact signed nonce-bound token pair', async () => {
    const authenticationTimeSeconds = Math.floor(Date.now() / 1000);
    const id = token({ token_use: 'id', aud: 'fixture-client', email_verified: true,
      nonce: 'step-up-nonce', amr: ['pwd', 'mfa'], auth_time: authenticationTimeSeconds });
    const access = token({ token_use: 'access', client_id: 'fixture-client', scope: 'openid' });
    await expect(verifier.verifyLocalStepUpPair(id, access, 'step-up-nonce')).resolves.toEqual({
      identity: { provider: issuer, subject: 'fixture-subject', emailVerified: true }, authenticationTimeSeconds,
    });
    await expect(verifier.verifyLocalStepUpPair(id, access, 'wrong-nonce'))
      .rejects.toMatchObject({ code: 'INVALID_IDENTITY_TOKEN' });
  });
  it('never enables fixture step-up claims in production mode', async () => {
    const production = new CognitoTokenVerifier({ issuer, clientId: 'fixture-client',
      jwksUri: `${issuer}/.well-known/jwks.json`, requiredScopes: ['openid'], deploymentMode: 'production' });
    await expect(production.verifyLocalStepUpPair('not-sent', 'not-sent', 'fixture-nonce'))
      .rejects.toMatchObject({ code: 'IDENTITY_VERIFIER_CONFIGURATION_ERROR' });
  });
  it('requires signed Cognito loa:4 claims in sandbox and keeps production JWKS URL validation', async () => {
    const jwksUri = `${issuer}/.well-known/jwks.json`;
    const sandbox = new CognitoTokenVerifier({ issuer, clientId: 'fixture-client', jwksUri,
      requiredScopes: ['openid'], deploymentMode: 'sandbox' });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === jwksUri) {
        return originalFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks`, init);
      }
      return originalFetch(input, init);
    }) as typeof fetch;
    try {
      const authenticationTimeSeconds = Math.floor(Date.now() / 1000);
      const access = token({ token_use: 'access', client_id: 'fixture-client', scope: 'openid' });
      const valid = token({ token_use: 'id', aud: 'fixture-client', email_verified: true,
        nonce: 'sandbox-nonce', acr: 'urn:cognito:loa:4', amr: ['pwd', 'otp'], auth_time: authenticationTimeSeconds });
      await expect(sandbox.verifyLocalStepUpPair(valid, access, 'sandbox-nonce')).resolves.toMatchObject({
        authenticationTimeSeconds, identity: { subject: 'fixture-subject', emailVerified: true },
      });
      const missingLevel = token({ token_use: 'id', aud: 'fixture-client', email_verified: true,
        nonce: 'sandbox-nonce', amr: ['pwd', 'otp'], auth_time: authenticationTimeSeconds });
      await expect(sandbox.verifyLocalStepUpPair(missingLevel, access, 'sandbox-nonce'))
        .rejects.toMatchObject({ code: 'INVALID_IDENTITY_TOKEN' });
      const weakerLevel = token({ token_use: 'id', aud: 'fixture-client', email_verified: true,
        nonce: 'sandbox-nonce', acr: 'urn:cognito:loa:1', amr: ['pwd'], auth_time: authenticationTimeSeconds });
      await expect(sandbox.verifyLocalStepUpPair(weakerLevel, access, 'sandbox-nonce'))
        .rejects.toMatchObject({ code: 'INVALID_IDENTITY_TOKEN' });
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(() => new CognitoTokenVerifier({ issuer, clientId: 'fixture-client',
      jwksUri: `http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks`,
      requiredScopes: ['openid'], deploymentMode: 'sandbox' })).toThrow(expect.objectContaining({
        code: 'IDENTITY_VERIFIER_CONFIGURATION_ERROR',
      }));
  });
  it.each([
    { amr: ['pwd'], auth_time: 100 }, { amr: 'mfa', auth_time: 100 },
    { amr: ['mfa', 1], auth_time: 100 }, { amr: ['mfa'], auth_time: '100' },
    { amr: ['mfa'], auth_time: -1 }, { amr: ['mfa'], auth_time: 1.5 },
  ])('rejects malformed or missing local MFA evidence %j', async evidence => {
    const id = token({ token_use: 'id', aud: 'fixture-client', email_verified: true, nonce: 'step-up-nonce', ...evidence });
    const access = token({ token_use: 'access', client_id: 'fixture-client', scope: 'openid' });
    await expect(verifier.verifyLocalStepUpPair(id, access, 'step-up-nonce'))
      .rejects.toMatchObject({ code: 'INVALID_IDENTITY_TOKEN' });
  });

  it('preserves only a signed Cognito username as the provider administration target', async () => {
    const idToken = token({ token_use: 'id', aud: 'fixture-client', nonce: 'fixture-nonce',
      email_verified: true, 'cognito:username': 'Google_fixture-user' });
    const accessToken = token({ token_use: 'access', client_id: 'fixture-client', scope: 'openid' });
    await expect(verifier.verifyPair(idToken, accessToken, 'fixture-nonce')).resolves.toMatchObject({
      providerUsername: 'Google_fixture-user', subject: 'fixture-subject',
    });
  });
  it.each([['injected-array'], '', 'line\nbreak'])('rejects a malformed signed provider username %j', async username => {
    const idToken = token({ token_use: 'id', aud: 'fixture-client', nonce: 'fixture-nonce',
      email_verified: true, 'cognito:username': username });
    const accessToken = token({ token_use: 'access', client_id: 'fixture-client', scope: 'openid' });
    await expect(verifier.verifyPair(idToken, accessToken, 'fixture-nonce'))
      .rejects.toMatchObject({ code: 'INVALID_IDENTITY_TOKEN' });
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });

  afterEach(() => {
    responseStatus = 200;
    jwksRequestCount = 0;
    jwksKeys = [{
      ...publicKey.export({ format: 'jwk' }),
      kid: 'fixture-key',
      alg: 'RS256',
      use: 'sig',
    }];
  });

  it('rejects an insecure production JWKS configuration before verification', () => {
    expect(() => new CognitoTokenVerifier({
      issuer,
      clientId: 'fixture-client',
      jwksUri: 'http://identity-provider.example.test/jwks',
      requiredScopes: ['openid'],
      deploymentMode: 'production',
    } as CognitoTokenVerifierConfig)).toThrow(expect.objectContaining({
      code: 'IDENTITY_VERIFIER_CONFIGURATION_ERROR',
    }));
  });

  it('rejects an unknown deployment mode supplied by runtime configuration', () => {
    expect(() => new CognitoTokenVerifier({
      issuer,
      clientId: 'fixture-client',
      jwksUri: `http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks`,
      requiredScopes: ['openid'],
      deploymentMode: 'staging',
    } as unknown as CognitoTokenVerifierConfig)).toThrow(expect.objectContaining({
      code: 'IDENTITY_VERIFIER_CONFIGURATION_ERROR',
    }));
  });

  it('reuses the production verifier JWKS cache across token pairs', async () => {
    const idToken = token({
      token_use: 'id', aud: 'fixture-client', nonce: 'nonce', email_verified: true,
    });
    const accessToken = token({
      token_use: 'access', client_id: 'fixture-client', scope: 'openid',
    });

    await verifier.verifyPair(idToken, accessToken, 'nonce');
    await verifier.verifyPair(idToken, accessToken, 'nonce');

    expect(jwksRequestCount).toBe(1);
  });

  it('refreshes JWKS once when Cognito rotates to a new signing key', async () => {
    await verifier.verifyPair(
      token({ token_use: 'id', aud: 'fixture-client', nonce: 'nonce', email_verified: true }),
      token({ token_use: 'access', client_id: 'fixture-client', scope: 'openid' }),
      'nonce',
    );
    jwksKeys = [
      ...jwksKeys,
      {
        ...rotatedKeyPair.publicKey.export({ format: 'jwk' }),
        kid: 'rotated-key',
        alg: 'RS256',
        use: 'sig',
      },
    ];

    await expect(verifier.verifyPair(
      token(
        { token_use: 'id', aud: 'fixture-client', nonce: 'nonce', email_verified: true },
        rotatedKeyPair.privateKey,
        'rotated-key',
      ),
      token(
        { token_use: 'access', client_id: 'fixture-client', scope: 'openid' },
        rotatedKeyPair.privateKey,
        'rotated-key',
      ),
      'nonce',
    )).resolves.toMatchObject({ subject: 'fixture-subject' });
    expect(jwksRequestCount).toBe(2);
  });

  it.each([
    {
      name: 'issuer',
      idClaims: { iss: 'https://attacker.example.test', token_use: 'id', aud: 'fixture-client', nonce: 'nonce', email_verified: true },
      accessClaims: { token_use: 'access', client_id: 'fixture-client', scope: 'openid' },
    },
    {
      name: 'ID token client',
      idClaims: { token_use: 'id', aud: 'wrong-client', nonce: 'nonce', email_verified: true },
      accessClaims: { token_use: 'access', client_id: 'fixture-client', scope: 'openid' },
    },
    {
      name: 'access token client',
      idClaims: { token_use: 'id', aud: 'fixture-client', nonce: 'nonce', email_verified: true },
      accessClaims: { token_use: 'access', client_id: 'wrong-client', scope: 'openid' },
    },
    {
      name: 'token use',
      idClaims: { token_use: 'access', aud: 'fixture-client', nonce: 'nonce', email_verified: true },
      accessClaims: { token_use: 'access', client_id: 'fixture-client', scope: 'openid' },
    },
    {
      name: 'subject correlation',
      idClaims: { token_use: 'id', aud: 'fixture-client', nonce: 'nonce', email_verified: true },
      accessClaims: { sub: 'different-subject', token_use: 'access', client_id: 'fixture-client', scope: 'openid' },
    },
    {
      name: 'required scope',
      idClaims: { token_use: 'id', aud: 'fixture-client', nonce: 'nonce', email_verified: true },
      accessClaims: { token_use: 'access', client_id: 'fixture-client', scope: 'profile' },
    },
    {
      name: 'email verification type',
      idClaims: { token_use: 'id', aud: 'fixture-client', nonce: 'nonce', email_verified: 'true' },
      accessClaims: { token_use: 'access', client_id: 'fixture-client', scope: 'openid' },
    },
    {
      name: 'expiration',
      idClaims: { exp: Math.floor(Date.now() / 1000) - 60, token_use: 'id', aud: 'fixture-client', nonce: 'nonce', email_verified: true },
      accessClaims: { token_use: 'access', client_id: 'fixture-client', scope: 'openid' },
    },
  ])('rejects an invalid $name claim with a safe error', async ({ idClaims, accessClaims }) => {
    await expect(verifier.verifyPair(
      token(idClaims),
      token(accessClaims),
      'nonce',
    )).rejects.toMatchObject({ code: 'INVALID_IDENTITY_TOKEN' });
  });

  it('rejects a token signed by an untrusted key', async () => {
    await expect(verifier.verifyPair(
      token(
        { token_use: 'id', aud: 'fixture-client', nonce: 'nonce', email_verified: true },
        rotatedKeyPair.privateKey,
      ),
      token({ token_use: 'access', client_id: 'fixture-client', scope: 'openid' }),
      'nonce',
    )).rejects.toMatchObject({ code: 'INVALID_IDENTITY_TOKEN' });
  });

  it('maps malformed tokens to a stable safe identity error', async () => {
    await expect(verifier.verifyPair('secret-invalid-token', 'invalid', 'nonce'))
      .rejects.toMatchObject({ code: 'INVALID_IDENTITY_TOKEN', message: 'Identity token is invalid.' });
  });

  it('verifies refresh tokens against the stored subject without inventing a callback nonce', async () => {
    const refreshVerifier = createVerifier() as CognitoTokenVerifier;
    const id = token({ token_use: 'id', aud: 'fixture-client', email_verified: true });
    const access = token({ token_use: 'access', client_id: 'fixture-client', scope: 'openid' });
    await expect(refreshVerifier.verifyRefreshPair(id, access, 'fixture-subject'))
      .resolves.toEqual({ provider: issuer, subject: 'fixture-subject', emailVerified: true });
    await expect(refreshVerifier.verifyRefreshPair(id, access, 'different-subject'))
      .rejects.toMatchObject({ code: 'INVALID_IDENTITY_TOKEN' });
    await expect(refreshVerifier.verifyPair(id, access, 'callback-nonce'))
      .rejects.toMatchObject({ code: 'INVALID_IDENTITY_TOKEN' });
  });

  it.each(['id', 'access'])('rejects a signed %s token without an expiry claim', async (kind) => {
    const idClaims: Record<string, unknown> = {
      token_use: 'id', aud: 'fixture-client', nonce: 'nonce', email_verified: true,
    };
    const accessClaims: Record<string, unknown> = {
      token_use: 'access', client_id: 'fixture-client', scope: 'openid',
    };
    (kind === 'id' ? idClaims : accessClaims).exp = undefined;
    await expect(verifier.verifyPair(token(idClaims), token(accessClaims), 'nonce'))
      .rejects.toMatchObject({ code: 'INVALID_IDENTITY_TOKEN' });
  });

  it('maps JWKS HTTP failures to provider unavailable', async () => {
    responseStatus = 503;
    await expect(verifier.verifyPair(
      token({ token_use: 'id', aud: 'fixture-client', nonce: 'nonce', email_verified: true }),
      token({ token_use: 'access', client_id: 'fixture-client', scope: 'openid' }), 'nonce',
    )).rejects.toMatchObject({ code: 'IDENTITY_PROVIDER_UNAVAILABLE' });
  });

  it('maps nonce mismatch to invalid identity token', async () => {
    await expect(verifier.verifyPair(
      token({ token_use: 'id', aud: 'fixture-client', nonce: 'wrong', email_verified: true }),
      token({ token_use: 'access', client_id: 'fixture-client', scope: 'openid' }), 'nonce',
    )).rejects.toMatchObject({ code: 'INVALID_IDENTITY_TOKEN' });
  });

  it('preserves unexpected failures instead of reporting invalid credentials', async () => {
    const failure = new Error('Unexpected transport implementation failure');
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(failure);
    try {
      await expect(verifier.verifyPair(
        token({ token_use: 'id', aud: 'fixture-client', nonce: 'nonce', email_verified: true }),
        token({ token_use: 'access', client_id: 'fixture-client', scope: 'openid' }), 'nonce',
      )).rejects.toBe(failure);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('returns verified external identity without trusting provider groups', async () => {
    await expect(verifier.verifyPair(
      token({ token_use: 'id', aud: 'fixture-client', nonce: 'attempt-nonce', email_verified: true, 'cognito:groups': ['ADMIN'] }),
      token({ token_use: 'access', client_id: 'fixture-client', scope: 'openid' }),
      'attempt-nonce',
    )).resolves.toEqual({ provider: issuer, subject: 'fixture-subject', emailVerified: true });
  });
});
