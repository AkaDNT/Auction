import { createHash, randomBytes } from 'node:crypto';
import { LocalTokenCipher } from '../../../packages/backend/src/modules/identity/infrastructure/crypto/local-token-cipher';
import { CreateUserSession } from '../../../packages/backend/src/modules/identity/infrastructure/database/create-user-session';
import { TypeOrmUnitOfWork } from '../../../packages/backend/src/infrastructure/database/unit-of-work';
import { Test } from '@nestjs/testing';
import { CompleteLoginCallback, LocalLoginModule } from '@repo/backend';
import { BeginTotpEnrollment, CompleteTotpEnrollment } from '../../../packages/backend/src/modules/identity/application/enroll-totp';
import { CognitoTotpEnrollmentClient } from '../../../packages/backend/src/modules/identity/infrastructure/cognito/cognito-totp-enrollment-client';
import { runMigrationsWithAdvisoryLock } from '../../../packages/backend/src/infrastructure/database/migration-runner';
import { createDisposableTestDatabase } from '../../../packages/backend/test/database-test-harness';
import request from 'supertest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const { load } = createRequire(__filename)('js-yaml') as { load(source: string): unknown };
type InternalContract = {
  paths: Record<string, { post: { responses: Record<string, { $ref: string }> } }>;
  components: {
    securitySchemes: { InternalServiceCredential: { type: string; in: string; name: string } };
    responses: { SafeError: { content: { 'application/json': { schema: {
      type: string; additionalProperties: boolean; required: string[];
      properties: Record<string, { type: string; enum?: string[]; format?: string }>;
    } } }; headers: Record<string, { schema: { const?: string; format?: string } }> } };
  };
};

describe('Local login production provider registration', () => {
  it('resolves callback through production DatabaseModule and configured factory', async () => {
    const fixture = await createDisposableTestDatabase();
    await runMigrationsWithAdvisoryLock(fixture.dataSource);
    const credential = randomBytes(32).toString('base64url');
    const values = { DATABASE_URL: (fixture.dataSource.options as { url: string }).url,
      INTERNAL_SERVICE_CREDENTIAL: credential,
      IDENTITY_MODE: 'local', IDENTITY_LOCAL_KEY: randomBytes(32).toString('base64'),
      COGNITO_ISSUER: 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture',
      COGNITO_CLIENT_ID: 'fixture', COGNITO_JWKS_URI: 'http://127.0.0.1:9999/jwks',
      COGNITO_TOKEN_ENDPOINT: 'http://127.0.0.1:9999/oauth2/token',
      COGNITO_REDIRECT_URI: 'http://localhost:3000/api/auth/callback' };
    const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
    Object.assign(process.env, values);
    try {
      const module = await Test.createTestingModule({ imports: [LocalLoginModule] }).compile();
      const app = module.createNestApplication();
      try {
        await app.init();
        const [{ id: logoutUserId }] = await fixture.dataSource.query('INSERT INTO identity.users (id) VALUES (gen_random_uuid()) RETURNING id');
        const logoutCsrf = randomBytes(32).toString('base64url');
        const logoutCredential = await new CreateUserSession(new TypeOrmUnitOfWork(fixture.dataSource),
          new LocalTokenCipher(new Map([[1, Buffer.from(values.IDENTITY_LOCAL_KEY, 'base64')]]), 1, 'local'))
          .execute(logoutUserId, Buffer.from('logout persistence fixture'), new Date(Date.now() + 86400000), undefined, undefined, logoutCsrf);
        const logoutInput = { credential: logoutCredential, csrfToken: logoutCsrf, origin: 'http://localhost:3000', scope: 'ALL' };
        await request(app.getHttpServer()).post('/internal/identity/logout')
          .set('x-internal-service-credential', credential).send({ ...logoutInput, origin: 'https://attacker.test' }).expect(403);
        await request(app.getHttpServer()).post('/internal/identity/logout')
          .set('x-internal-service-credential', credential)
          .send({ ...logoutInput, csrfToken: randomBytes(32).toString('base64url') }).expect(403);
        await request(app.getHttpServer()).post('/internal/identity/logout').send(logoutInput).expect(401);
        await request(app.getHttpServer()).post('/internal/identity/logout')
          .set('x-internal-service-credential', credential).send({ ...logoutInput, userId: logoutUserId }).expect(400);
        const logout = await request(app.getHttpServer()).post('/internal/identity/logout')
          .set('x-internal-service-credential', credential).send(logoutInput).expect(202).expect('Cache-Control', 'no-store');
        expect(logout.body).toEqual({ operationId: expect.stringMatching(/^[0-9a-f-]{36}$/), status: 'PENDING', localRevoked: true });
        await request(app.getHttpServer()).post('/internal/identity/logout')
          .set('x-internal-service-credential', credential).send(logoutInput).expect(202).expect(logout.body);
        expect(await fixture.dataSource.query('SELECT revoked_at IS NOT NULL AS revoked FROM identity.sessions WHERE user_id = $1', [logoutUserId]))
          .toEqual([{ revoked: true }]);
        expect(module.get(CompleteLoginCallback)).toBeInstanceOf(CompleteLoginCallback);
        expect(module.get(BeginTotpEnrollment)).toBeInstanceOf(BeginTotpEnrollment);
        expect(module.get(CompleteTotpEnrollment)).toBeInstanceOf(CompleteTotpEnrollment);
        expect(module.get(CognitoTotpEnrollmentClient)).toBeInstanceOf(CognitoTotpEnrollmentClient);
        await request(app.getHttpServer()).post('/internal/identity/mfa/totp/enrollment')
          .set('x-internal-service-credential', credential).send({}).expect(400).expect('Cache-Control', 'no-store');
        await request(app.getHttpServer()).post('/internal/identity/mfa/totp/enrollment/verify')
          .set('x-internal-service-credential', credential).send({}).expect(400).expect('Cache-Control', 'no-store');
        const binding = randomBytes(32).toString('base64url');
        const started = await request(app.getHttpServer()).post('/internal/identity/login-attempts')
          .set('x-internal-service-credential', credential).send({ binding })
          .expect(201).expect('Cache-Control', 'no-store');
        expect(Object.keys(started.body).sort()).toEqual(['authorizationUrl', 'state']);
        expect(started.body.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
        const authorize = new URL(started.body.authorizationUrl);
        expect(authorize.origin + authorize.pathname).toBe('http://127.0.0.1:9999/oauth2/authorize');
        expect(authorize.searchParams.get('state')).toBe(started.body.state);
        expect(authorize.searchParams.get('response_type')).toBe('code');
        expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
        expect(authorize.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(authorize.searchParams.get('nonce')).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(authorize.searchParams.get('redirect_uri')).toBe(values.COGNITO_REDIRECT_URI);
        expect(authorize.searchParams.get('client_id')).toBe('fixture');
        expect(authorize.searchParams.get('scope')).toBe('openid email aws.cognito.signin.user.admin');
        const [storedAttempt] = await fixture.dataSource.query(`SELECT id, encrypted_payload, key_version
          FROM identity.login_attempts WHERE state_hash = $1`,
        [createHash('sha256').update(started.body.state).digest('hex')]);
        expect(storedAttempt).toBeDefined();
        const bytes = await new LocalTokenCipher(new Map([[1, Buffer.from(values.IDENTITY_LOCAL_KEY, 'base64')]]), 1, 'local')
          .decrypt({ ciphertext: storedAttempt.encrypted_payload, keyVersion: storedAttempt.key_version }, {
            purpose: 'login-attempt', attemptId: storedAttempt.id,
            bindingHash: createHash('sha256').update(binding).digest('hex'),
          });
        const storedSecrets = JSON.parse(bytes.toString('utf8'));
        expect(storedSecrets.nonce).toBe(authorize.searchParams.get('nonce'));
        expect(createHash('sha256').update(storedSecrets.verifier).digest('base64url'))
          .toBe(authorize.searchParams.get('code_challenge'));
        expect(JSON.stringify(started.body)).not.toContain(storedSecrets.verifier);
        await request(app.getHttpServer()).post('/internal/identity/login-attempts')
          .send({ binding }).expect(401);
        await request(app.getHttpServer()).post('/internal/identity/login-attempts')
          .set('x-internal-service-credential', credential)
          .send({ binding, redirectUri: 'https://attacker.example' }).expect(400);
        const unauthorized = await request(app.getHttpServer()).post('/internal/identity/callback')
          .set('x-request-id', 'untrusted-input').send({}).expect(401);
        expect(unauthorized.body).toEqual({ code: 'UNAUTHORIZED', message: 'Authentication is required.',
          requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
        expect(unauthorized.headers['x-request-id']).toBe(unauthorized.body.requestId);
        expect(unauthorized.headers['cache-control']).toBe('no-store');
        const invalid = await request(app.getHttpServer()).post('/internal/identity/callback')
          .set('x-internal-service-credential', credential).send({ nonce: 'injected-secret' }).expect(400);
        expect(invalid.body).toEqual({ code: 'VALIDATION_ERROR', message: 'Request input is invalid.',
          requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
        expect(invalid.headers['x-request-id']).toBe(invalid.body.requestId);
        expect(invalid.headers['cache-control']).toBe('no-store');
        const expired = await request(app.getHttpServer()).post('/internal/identity/callback')
          .set('x-internal-service-credential', credential).send({
            state: randomBytes(32).toString('base64url'),
            binding: randomBytes(32).toString('base64url'), code: 'unused-code',
          }).expect(401);
        expect(expired.body).toEqual({ code: 'UNAUTHORIZED', message: 'Authentication is required.',
          requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
        const contract = load(readFileSync(join(__dirname, '../../../packages/contracts/internal-openapi.yaml'), 'utf8')) as InternalContract;
        expect(contract.components.securitySchemes.InternalServiceCredential).toMatchObject({
          type: 'apiKey', in: 'header', name: 'x-internal-service-credential',
        });
        const error = contract.components.responses.SafeError;
        const schema = error.content['application/json'].schema;
        expect(schema.type).toBe('object');
        expect(schema.additionalProperties).toBe(false);
        expect(schema.properties.requestId).toEqual({ type: 'string', format: 'uuid' });
        for (const response of [unauthorized, invalid, expired]) {
          expect(contract.paths['/internal/identity/callback'].post.responses[String(response.status)])
            .toEqual({ $ref: '#/components/responses/SafeError' });
          expect(Object.keys(response.body).sort()).toEqual([...schema.required].sort());
          expect(Object.keys(response.body).sort()).toEqual(Object.keys(schema.properties).sort());
          expect(schema.properties.code.enum).toContain(response.body.code);
          for (const property of Object.keys(schema.properties)) {
            expect(typeof response.body[property]).toBe(schema.properties[property].type);
          }
          expect(response.headers['cache-control']).toBe(error.headers['Cache-Control'].schema.const);
          expect(response.headers['x-request-id']).toBe(response.body.requestId);
        }
      } finally { await app.close(); }
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await fixture.dispose();
    }
  });
});
