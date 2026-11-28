import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DataSource } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { LocalTokenCipher } from '../crypto/local-token-cipher';
import { CreateUserSession } from '../database/create-user-session';
import { ClaimRefreshLease } from '../database/claim-refresh-lease';
import { ReadRefreshBundle } from '../database/read-refresh-bundle';
import { CompleteRefreshLease } from '../database/complete-refresh-lease';
import { CognitoRefreshClient } from './cognito-refresh-client';
import { CognitoTokenVerifier } from './cognito-token-verifier';
import { RefreshUserSession } from '../../application/refresh-user-session';
import { InvalidateEmailVerification } from '../database/invalidate-email-verification';
import { ExchangeIdentitySession } from '../../application/exchange-identity-session';
import { ResolveIdentityAccount } from '../../application/use-cases/resolve-identity-account';
import { PostgresIdentityAccountRepository } from '../database/postgres-identity-account-repository';
import { StoreLoginAttempt } from '../database/store-login-attempt';
import { ConsumeLoginAttempt } from '../database/consume-login-attempt';
import { ResolveLoginAttempt } from '../database/resolve-login-attempt';
import { CompleteLoginCallback } from './complete-login-callback';
import { createLocalLoginCallback } from './create-local-login-callback';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { LocalLoginModule } from './local-login.module';
import { ReadActiveSession } from '../database/read-active-session';

describe('Production refresh composition with signed provider HTTP fixtures', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  let server: Server;
  let base: string;
  let emailVerified = true;
  let callbackNonce: string | undefined;
  let jwksUnavailable = false;
  let tokenEndpointUnavailable = false;
  let rotateRefreshToken = true;
  let providerSubject = 'subject';
  let tokenRequestCount = 0;
  const issuer = 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture';
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  function jwt(claims: Record<string, unknown>) {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'fixture' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ iss: issuer, sub: providerSubject, exp: Math.floor(Date.now() / 1000) + 900, ...claims })).toString('base64url');
    const value = `${header}.${payload}`;
    return `${value}.${sign('RSA-SHA256', Buffer.from(value), keys.privateKey).toString('base64url')}`;
  }
  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
    server = createServer((request, response) => {
      if (request.url === '/oauth2/token' && tokenEndpointUnavailable) {
        tokenRequestCount += 1;
        response.writeHead(503).end('provider-sensitive-details');
        return;
      }
      if (request.url === '/oauth2/token') tokenRequestCount += 1;
      if (request.url === '/jwks' && jwksUnavailable) {
        response.writeHead(503).end('provider-sensitive-details');
        return;
      }
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(request.url === '/jwks' ? {
        keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'fixture', alg: 'RS256', use: 'sig' }],
      } : {
        access_token: jwt({ token_use: 'access', client_id: 'client', scope: 'openid' }),
        id_token: jwt({ token_use: 'id', aud: 'client', email_verified: emailVerified, nonce: callbackNonce,
          'cognito:username': 'Google_fixture-user' }),
        ...(rotateRefreshToken ? { refresh_token: 'rotated-fixture' } : {}), token_type: 'Bearer',
      }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await dispose();
  });
  it('rotates a verified bundle through real mapper, verifier, cipher and persistence', async () => {
    const userId = randomUUID();
    await db.query('INSERT INTO identity.users (id) VALUES ($1)', [userId]);
    await db.query(`INSERT INTO identity.user_identities (id, user_id, provider, provider_subject)
      VALUES ($1, $2, $3, 'subject')`, [randomUUID(), userId, issuer]);
    const uow = new TypeOrmUnitOfWork(db);
    const cipher = new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local');
    await new CreateUserSession(uow, cipher).execute(userId, Buffer.from(JSON.stringify({
      schemaVersion: 1, provider: issuer, subject: 'subject', accessToken: 'old', idToken: 'old', refreshToken: 'old',
    })), new Date(Date.now() + 86400000), new Date(Date.now() - 60000));
    const [{ id }] = await db.query('SELECT id FROM identity.sessions WHERE user_id = $1', [userId]);
    const loader = new ReadRefreshBundle(uow, cipher);
    const service = new RefreshUserSession(new ClaimRefreshLease(uow), loader,
      new CognitoRefreshClient(`${base}/oauth2/token`, 'client', 'local'),
      new CognitoTokenVerifier({ issuer, clientId: 'client', jwksUri: `${base}/jwks`, requiredScopes: ['openid'], deploymentMode: 'local' }),
      new CompleteRefreshLease(uow, cipher), new InvalidateEmailVerification(uow));
    expect(await service.execute(id, userId)).toBe(true);
    expect((await loader.execute(id, userId)).refreshToken).toBe('rotated-fixture');
    expect((await loader.execute(id, userId)).providerUsername).toBe('Google_fixture-user');
    await db.query('UPDATE identity.users SET email_verified = true WHERE id = $1', [userId]);
    await db.query(`UPDATE identity.session_provider_tokens SET access_expires_at = clock_timestamp() - interval '1 minute' WHERE session_id = $1`, [id]);
    emailVerified = false;
    await expect(service.execute(id, userId)).rejects.toMatchObject({ code: 'INVALID_SESSION' });
    const [state] = await db.query(`SELECT u.email_verified, s.revoked_at IS NOT NULL AS revoked
      FROM identity.users u JOIN identity.sessions s ON s.user_id = u.id WHERE s.id = $1`, [id]);
    expect(state).toEqual({ email_verified: false, revoked: true });
  });
  it('keeps the existing refresh token when Cognito rotation is disabled', async () => {
    const userId = randomUUID();
    providerSubject = randomUUID();
    emailVerified = true;
    await db.query('INSERT INTO identity.users (id) VALUES ($1)', [userId]);
    await db.query(`INSERT INTO identity.user_identities (id, user_id, provider, provider_subject)
      VALUES ($1, $2, $3, $4)`, [randomUUID(), userId, issuer, providerSubject]);
    const uow = new TypeOrmUnitOfWork(db);
    const cipher = new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local');
    await new CreateUserSession(uow, cipher).execute(userId, Buffer.from(JSON.stringify({
      schemaVersion: 1, provider: issuer, subject: providerSubject, accessToken: 'old-access',
      idToken: 'old-id', refreshToken: 'original-refresh',
    })), new Date(Date.now() + 86400000), new Date(Date.now() - 60000));
    const [{ id }] = await db.query('SELECT id FROM identity.sessions WHERE user_id = $1', [userId]);
    const loader = new ReadRefreshBundle(uow, cipher);
    const service = new RefreshUserSession(new ClaimRefreshLease(uow), loader,
      new CognitoRefreshClient(`${base}/oauth2/token`, 'client', 'local'),
      new CognitoTokenVerifier({ issuer, clientId: 'client', jwksUri: `${base}/jwks`,
        requiredScopes: ['openid'], deploymentMode: 'local' }),
      new CompleteRefreshLease(uow, cipher), new InvalidateEmailVerification(uow));
    rotateRefreshToken = false;
    try {
      expect(await service.execute(id, userId)).toBe(true);
      expect((await loader.execute(id, userId)).refreshToken).toBe('original-refresh');
    } finally {
      rotateRefreshToken = true;
      providerSubject = 'subject';
    }
  });
  it('keeps the refresh lease after provider 5xx, refuses retry, then fails closed when the lease expires', async () => {
    const userId = randomUUID();
    const subject = randomUUID();
    await db.query('INSERT INTO identity.users (id) VALUES ($1)', [userId]);
    await db.query(`INSERT INTO identity.user_identities (id, user_id, provider, provider_subject)
      VALUES ($1, $2, $3, $4)`, [randomUUID(), userId, issuer, subject]);
    const localKey = randomBytes(32);
    const cipher = new LocalTokenCipher(new Map([[1, localKey]]), 1, 'local');
    const bundle = { schemaVersion: 1, provider: issuer, subject,
      accessToken: 'expired-access', idToken: 'expired-id', refreshToken: 'refresh-fixture' };
    const credential = await new CreateUserSession(new TypeOrmUnitOfWork(db), cipher).execute(
      userId, Buffer.from(JSON.stringify(bundle)), new Date(Date.now() + 86400000), new Date(Date.now() - 60000));
    const [{ id: sessionId }] = await db.query('SELECT id FROM identity.sessions WHERE user_id = $1', [userId]);
    const environment = {
      DATABASE_URL: (db.options as { url: string }).url,
      INTERNAL_SERVICE_CREDENTIAL: randomBytes(32).toString('base64url'),
      IDENTITY_MODE: 'local', IDENTITY_LOCAL_KEY: localKey.toString('base64'),
      COGNITO_ISSUER: issuer, COGNITO_CLIENT_ID: 'client', COGNITO_JWKS_URI: `${base}/jwks`,
      COGNITO_TOKEN_ENDPOINT: `${base}/oauth2/token`,
      COGNITO_REDIRECT_URI: 'http://localhost:3000/api/auth/callback',
    };
    const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
    Object.assign(process.env, environment);
    tokenEndpointUnavailable = true;
    tokenRequestCount = 0;
    try {
      const module = await Test.createTestingModule({ imports: [LocalLoginModule] }).compile();
      const app = module.createNestApplication();
      try {
        await app.init();
        const callSession = () => request(app.getHttpServer()).post('/internal/identity/session')
          .set('x-internal-service-credential', environment.INTERNAL_SERVICE_CREDENTIAL)
          .send({ credential });

        const first = await callSession().expect(503).expect('Cache-Control', 'no-store');
        expect(first.body).toEqual({ code: 'SERVICE_UNAVAILABLE',
          message: 'Service is temporarily unavailable.', requestId: expect.any(String) });
        expect(JSON.stringify(first.body)).not.toContain('provider-sensitive-details');
        expect(tokenRequestCount).toBe(1);

        const [leased] = await db.query(`SELECT refresh_lease_token IS NOT NULL AS leased,
          refresh_lease_until > clock_timestamp() AS lease_active
          FROM identity.session_provider_tokens WHERE session_id = $1`, [sessionId]);
        expect(leased).toEqual({ leased: true, lease_active: true });

        await callSession().expect(503).expect('Cache-Control', 'no-store');
        expect(tokenRequestCount).toBe(1);

        await db.query(`UPDATE identity.session_provider_tokens
          SET refresh_lease_until = clock_timestamp() - interval '1 second' WHERE session_id = $1`, [sessionId]);
        const expiredLease = await callSession().expect(401).expect('Cache-Control', 'no-store');
        expect(expiredLease.body).toMatchObject({ code: 'UNAUTHORIZED' });
        expect(tokenRequestCount).toBe(1);
      } finally { await app.close(); }
    } finally {
      tokenEndpointUnavailable = false;
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
  it('completes a browser-bound callback through production composition and rejects replay', async () => {
    const uow = new TypeOrmUnitOfWork(db);
    const localKey = randomBytes(32);
    const cipher = new LocalTokenCipher(new Map([[1, localKey]]), 1, 'local');
    const binding = randomBytes(32).toString('base64url');
    const attempt = await new StoreLoginAttempt(uow, cipher).execute(binding);
    callbackNonce = attempt.nonce;
    emailVerified = true;
    const environment = {
      DATABASE_URL: (db.options as { url: string }).url,
      INTERNAL_SERVICE_CREDENTIAL: randomBytes(32).toString('base64url'),
      IDENTITY_MODE: 'local', IDENTITY_LOCAL_KEY: localKey.toString('base64'),
      COGNITO_ISSUER: issuer, COGNITO_CLIENT_ID: 'client', COGNITO_JWKS_URI: `${base}/jwks`,
      COGNITO_TOKEN_ENDPOINT: `${base}/oauth2/token`,
      COGNITO_REDIRECT_URI: 'http://localhost:3000/api/auth/callback',
    };
    const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
    Object.assign(process.env, environment);
    let result: unknown;
    try {
      const module = await Test.createTestingModule({ imports: [LocalLoginModule] }).compile();
      const app = module.createNestApplication();
      try {
        await app.init();
        const response = await request(app.getHttpServer()).post('/internal/identity/callback')
          .set('x-internal-service-credential', environment.INTERNAL_SERVICE_CREDENTIAL)
          .send({ state: attempt.state, binding, code: 'fixture-code' })
          .expect(201).expect('Cache-Control', 'no-store');
        expect(Object.keys(response.body).sort()).toEqual(['absoluteExpiresAt', 'credential', 'csrfToken']);
        const session = await request(app.getHttpServer()).post('/internal/identity/session')
          .set('x-internal-service-credential', environment.INTERNAL_SERVICE_CREDENTIAL)
          .send({ credential: response.body.credential }).expect(200).expect('Cache-Control', 'no-store');
        expect(session.body).toEqual({ userId: expect.stringMatching(/^[0-9a-f-]{36}$/),
          emailVerified: true, sessionKind: 'USER', permissions: [],
          expiresAt: expect.any(String), absoluteExpiresAt: response.body.absoluteExpiresAt });
        const csrfInput = { credential: response.body.credential, csrfToken: response.body.csrfToken,
          origin: 'http://localhost:3000' };
        await request(app.getHttpServer()).post('/internal/identity/session/csrf')
          .set('x-internal-service-credential', environment.INTERNAL_SERVICE_CREDENTIAL)
          .send(csrfInput).expect(200).expect({ valid: true });
        await request(app.getHttpServer()).post('/internal/identity/session/csrf')
          .set('x-internal-service-credential', environment.INTERNAL_SERVICE_CREDENTIAL)
          .send({ ...csrfInput, csrfToken: randomBytes(32).toString('base64url') }).expect(403);
        await request(app.getHttpServer()).post('/internal/identity/session/csrf')
          .set('x-internal-service-credential', environment.INTERNAL_SERVICE_CREDENTIAL)
          .send({ ...csrfInput, origin: 'https://attacker.example' }).expect(403);
        await request(app.getHttpServer()).post('/internal/identity/session')
          .send({ credential: response.body.credential }).expect(401);
        await request(app.getHttpServer()).post('/internal/identity/session')
          .set('x-internal-service-credential', environment.INTERNAL_SERVICE_CREDENTIAL)
          .send({ credential: response.body.credential, roles: ['ADMIN'] }).expect(400);
        const [{ id: sessionId, idle_expires_at: idle, last_activity_at: activity }] = await db.query(
          'SELECT id, idle_expires_at, last_activity_at FROM identity.sessions WHERE credential_hash = $1',
          [createHash('sha256').update(response.body.credential).digest('hex')]);
        await db.query(`INSERT INTO identity.role_grants (user_id, role_code) VALUES ($1, 'MODERATOR')`, [session.body.userId]);
        const permitted = await request(app.getHttpServer()).post('/internal/identity/session')
          .set('x-internal-service-credential', environment.INTERNAL_SERVICE_CREDENTIAL)
          .send({ credential: response.body.credential }).expect(200);
        expect(permitted.body.permissions).toEqual(['listing.review', 'seller.review']);
        expect(permitted.body.sessionKind).toBe('USER');
        await db.query(`DELETE FROM identity.role_grants WHERE user_id = $1 AND role_code = 'MODERATOR'`, [session.body.userId]);
        const [tokens] = await db.query('SELECT * FROM identity.session_provider_tokens WHERE session_id = $1', [sessionId]);
        const context = { sessionId, userId: session.body.userId };
        const bundle = JSON.parse((await cipher.decrypt({ ciphertext: tokens.encrypted_token_bundle,
          keyVersion: tokens.key_version }, context)).toString('utf8'));
        expect(bundle.providerUsername).toBe('Google_fixture-user');
        const tampered = await cipher.encrypt(Buffer.from(JSON.stringify({ ...bundle,
          accessToken: jwt({ token_use: 'access', client_id: 'wrong-client', scope: 'openid' }),
        })), context);
        await db.query('UPDATE identity.session_provider_tokens SET encrypted_token_bundle = $2 WHERE session_id = $1',
          [sessionId, tampered.ciphertext]);
        await request(app.getHttpServer()).post('/internal/identity/session')
          .set('x-internal-service-credential', environment.INTERNAL_SERVICE_CREDENTIAL)
          .send({ credential: response.body.credential }).expect(401);
        await db.query(`UPDATE identity.session_provider_tokens SET encrypted_token_bundle = $2,
          access_expires_at = clock_timestamp() - interval '1 minute', refresh_lease_token = $3,
          refresh_lease_until = clock_timestamp() + interval '15 seconds' WHERE session_id = $1`,
        [sessionId, tokens.encrypted_token_bundle, randomUUID()]);
        const pending = await request(app.getHttpServer()).post('/internal/identity/session')
          .set('x-internal-service-credential', environment.INTERNAL_SERVICE_CREDENTIAL)
          .send({ credential: response.body.credential }).expect(503);
        expect(pending.body.code).toBe('SERVICE_UNAVAILABLE');
        await db.query(`UPDATE identity.session_provider_tokens SET access_expires_at = $2,
          refresh_lease_token = NULL, refresh_lease_until = NULL WHERE session_id = $1`, [sessionId, tokens.access_expires_at]);
        expect(await db.query('SELECT idle_expires_at, last_activity_at FROM identity.sessions WHERE id = $1', [sessionId]))
          .toEqual([{ idle_expires_at: idle, last_activity_at: activity }]);
        await db.query('UPDATE identity.sessions SET revoked_at = clock_timestamp() WHERE id = $1', [sessionId]);
        await request(app.getHttpServer()).post('/internal/identity/session')
          .set('x-internal-service-credential', environment.INTERNAL_SERVICE_CREDENTIAL)
          .send({ credential: response.body.credential }).expect(401);
        const operationId = randomUUID();
        await db.query(`INSERT INTO identity.provider_sign_out_operations
          (id, user_id, request_session_id, scope, status) VALUES ($1, $2, $3, 'ALL', 'PENDING')`,
        [operationId, session.body.userId, sessionId]);
        const pendingBinding = randomBytes(32).toString('base64url');
        const pendingAttempt = await new StoreLoginAttempt(uow, cipher).execute(pendingBinding);
        callbackNonce = pendingAttempt.nonce;
        const [{ count: beforeBlockedLogin }] = await db.query('SELECT count(*)::int AS count FROM identity.sessions');
        const blockedLogin = await request(app.getHttpServer()).post('/internal/identity/callback')
          .set('x-internal-service-credential', environment.INTERNAL_SERVICE_CREDENTIAL)
          .send({ state: pendingAttempt.state, binding: pendingBinding, code: 'fixture-code' }).expect(503);
        expect(blockedLogin.body.code).toBe('SERVICE_UNAVAILABLE');
        expect(await db.query('SELECT count(*)::int AS count FROM identity.sessions')).toEqual([{ count: beforeBlockedLogin }]);
        await db.query('DELETE FROM identity.provider_sign_out_operations WHERE id = $1', [operationId]);
        result = response.body;
      } finally { await app.close(); }
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
    expect(typeof result === 'object').toBe(true);
    const typed = result as unknown as { credential: string; csrfToken: string; absoluteExpiresAt: string };
    expect(typed.credential).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const [stored] = await db.query('SELECT csrf_token_hash, absolute_expires_at FROM identity.sessions WHERE credential_hash = $1',
      [createHash('sha256').update(typed.credential).digest('hex')]);
    expect(stored.csrf_token_hash).toBe(createHash('sha256').update(typed.csrfToken).digest('hex'));
    expect(typed.absoluteExpiresAt).toBe(stored.absolute_expires_at.toISOString());
    const callback = createLocalLoginCallback(uow, environment);
    await expect(callback.execute(attempt.state, binding, 'fixture-code'))
      .rejects.toThrow('Login attempt is invalid or expired.');
    callbackNonce = undefined;
  }, 30000);
  it('rejects signed callback tokens with the wrong nonce without creating a session', async () => {
    const uow = new TypeOrmUnitOfWork(db);
    const cipher = new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local');
    const binding = randomBytes(32).toString('base64url');
    const attempt = await new StoreLoginAttempt(uow, cipher).execute(binding);
    const [{ count: before }] = await db.query('SELECT count(*)::int AS count FROM identity.sessions');
    callbackNonce = 'wrong-provider-nonce';
    emailVerified = true;
    const callback = new CompleteLoginCallback(
      new ResolveLoginAttempt(new ConsumeLoginAttempt(uow), cipher),
      new CognitoRefreshClient(`${base}/oauth2/token`, 'client', 'local'),
      new ExchangeIdentitySession(new CognitoTokenVerifier({ issuer, clientId: 'client',
        jwksUri: `${base}/jwks`, requiredScopes: ['openid'], deploymentMode: 'local' }),
      new ResolveIdentityAccount(new PostgresIdentityAccountRepository(uow)), new CreateUserSession(uow, cipher)),
      'http://localhost:3000/api/auth/callback', new ReadActiveSession(uow));
    try {
      await expect(callback.execute(attempt.state, binding, 'fixture-code'))
        .rejects.toMatchObject({ code: 'INVALID_IDENTITY_TOKEN' });
      expect(await db.query('SELECT count(*)::int AS count FROM identity.sessions')).toEqual([{ count: before }]);
      await expect(callback.execute(attempt.state, binding, 'fixture-code'))
        .rejects.toThrow('Login attempt is invalid or expired.');
    } finally { callbackNonce = undefined; }
  });
  it.each([
    ['nonce', 401, 'UNAUTHORIZED', 'Authentication is required.'],
    ['jwks', 503, 'SERVICE_UNAVAILABLE', 'Service is temporarily unavailable.'],
    ['token-endpoint', 503, 'SERVICE_UNAVAILABLE', 'Service is temporarily unavailable.'],
    ['account', 403, 'FORBIDDEN', 'Access is not permitted.'],
  ] as const)('maps %s callback failure through the production HTTP boundary', async (scenario, status, code, message) => {
    const localKey = randomBytes(32);
    const binding = randomBytes(32).toString('base64url');
    const attempt = await new StoreLoginAttempt(new TypeOrmUnitOfWork(db),
      new LocalTokenCipher(new Map([[1, localKey]]), 1, 'local')).execute(binding);
    const [{ count: before }] = await db.query('SELECT count(*)::int AS count FROM identity.sessions');
    callbackNonce = scenario === 'nonce' ? 'wrong-provider-nonce' : attempt.nonce;
    emailVerified = true;
    jwksUnavailable = scenario === 'jwks';
    tokenEndpointUnavailable = scenario === 'token-endpoint';
    if (scenario === 'account') {
      const account = await new PostgresIdentityAccountRepository(new TypeOrmUnitOfWork(db))
        .resolve({ provider: issuer, subject: 'subject', emailVerified: true });
      await db.query(`UPDATE identity.users SET account_status = 'SUSPENDED' WHERE id = $1`, [account.userId]);
    }
    const environment = {
      DATABASE_URL: (db.options as { url: string }).url,
      INTERNAL_SERVICE_CREDENTIAL: randomBytes(32).toString('base64url'),
      IDENTITY_MODE: 'local', IDENTITY_LOCAL_KEY: localKey.toString('base64'),
      COGNITO_ISSUER: issuer, COGNITO_CLIENT_ID: 'client', COGNITO_JWKS_URI: `${base}/jwks`,
      COGNITO_TOKEN_ENDPOINT: `${base}/oauth2/token`,
      COGNITO_REDIRECT_URI: 'http://localhost:3000/api/auth/callback',
    };
    const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
    Object.assign(process.env, environment);
    try {
      const module = await Test.createTestingModule({ imports: [LocalLoginModule] }).compile();
      const app = module.createNestApplication();
      try {
        await app.init();
        const result = await request(app.getHttpServer()).post('/internal/identity/callback')
          .set('x-internal-service-credential', environment.INTERNAL_SERVICE_CREDENTIAL)
          .send({ state: attempt.state, binding, code: 'fixture-code' })
          .expect(status).expect('Cache-Control', 'no-store');
        expect(result.body).toEqual({ code, message, requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
        expect(result.headers['x-request-id']).toBe(result.body.requestId);
        expect(await db.query('SELECT count(*)::int AS count FROM identity.sessions')).toEqual([{ count: before }]);
        await request(app.getHttpServer()).post('/internal/identity/callback')
          .set('x-internal-service-credential', environment.INTERNAL_SERVICE_CREDENTIAL)
          .send({ state: attempt.state, binding, code: 'fixture-code' }).expect(401);
      } finally { await app.close(); }
    } finally {
      callbackNonce = undefined;
      jwksUnavailable = false;
      tokenEndpointUnavailable = false;
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      if (scenario === 'account') await db.query(`UPDATE identity.users SET account_status = 'ACTIVE'
        WHERE id IN (SELECT user_id FROM identity.user_identities WHERE provider = $1 AND provider_subject = 'subject')`, [issuer]);
    }
  });
  it('exchanges a signed callback pair into a USER session without trusting groups', async () => {
    const uow = new TypeOrmUnitOfWork(db);
    const cipher = new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local');
    const verifier = new CognitoTokenVerifier({ issuer, clientId: 'client', jwksUri: `${base}/jwks`,
      requiredScopes: ['openid'], deploymentMode: 'local' });
    const exchange = new ExchangeIdentitySession(verifier,
      new ResolveIdentityAccount(new PostgresIdentityAccountRepository(uow)), new CreateUserSession(uow, cipher));
    const subject = randomUUID();
    const attemptId = randomUUID();
    await db.query(`INSERT INTO identity.login_attempts
      (id, state_hash, binding_hash, encrypted_payload, key_version, consumed_at)
      VALUES ($1, $2, $3, $4, 1, clock_timestamp())`,
    [attemptId, randomBytes(32).toString('hex'), randomBytes(32).toString('hex'), Buffer.from('fixture')]);
    const idToken = jwt({ sub: subject, token_use: 'id', aud: 'client', nonce: 'attempt', email_verified: true, 'cognito:groups': ['ADMIN'] });
    const accessToken = jwt({ sub: subject, token_use: 'access', client_id: 'client', scope: 'openid' });
    const expiry = new Date(Date.now() + 86400000);
    const credential = await exchange.execute(idToken, accessToken, 'fixture-refresh', 'attempt', expiry, attemptId);
    await expect(exchange.execute(idToken, accessToken, 'fixture-refresh', 'attempt', expiry, attemptId))
      .rejects.toThrow('Login attempt has already created a session.');
    expect(credential).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const rows = await db.query(`SELECT s.session_kind, g.role_code FROM identity.sessions s
      JOIN identity.user_identities i ON i.user_id = s.user_id
      JOIN identity.role_grants g ON g.user_id = s.user_id
      WHERE i.provider = $1 AND i.provider_subject = $2`, [issuer, subject]);
    expect(rows).toEqual([{ session_kind: 'USER', role_code: 'USER' }]);
  });
});
