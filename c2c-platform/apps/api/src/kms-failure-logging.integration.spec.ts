import { KMSClient } from '@aws-sdk/client-kms';
import { Logger } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { bootstrapInternal } from './internal-main';
import { createDisposableTestDatabase } from '../../../packages/backend/test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../packages/backend/src/infrastructure/database/migration-runner';

describe('KMS operational failure logging through the internal production listener', () => {
  it('logs a sanitized KMS encryption failure with the inbound request correlation ID', async () => {
    const database = await createDisposableTestDatabase();
    await runMigrationsWithAdvisoryLock(database.dataSource);
    const probe = createServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const values: NodeJS.ProcessEnv = {
      DATABASE_URL: (database.dataSource.options as { url: string }).url,
      INTERNAL_API_PORT: String(port), IDENTITY_MODE: 'sandbox',
      INTERNAL_SERVICE_CREDENTIAL: randomBytes(32).toString('base64url'),
      AWS_REGION: 'ap-southeast-1', IDENTITY_AWS_PROFILE: 'kms-test-profile',
      IDENTITY_AWS_MFA_SERIAL: 'arn:aws:iam::955075461109:mfa/kms-test-device',
      IDENTITY_KMS_ROLE_ARN: 'arn:aws:iam::955075461109:role/auction/auction-c2c-sandbox-identity-provider-verification',
      IDENTITY_KMS_KEY_ID: 'arn:aws:kms:ap-southeast-1:955075461109:key/00000000-0000-0000-0000-000000000001',
      AWS_ENDPOINT_URL: '', AWS_ENDPOINT_URL_KMS: '',
      COGNITO_ISSUER: 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture',
      COGNITO_CLIENT_ID: 'fixtureclient',
      COGNITO_JWKS_URI: 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture/.well-known/jwks.json',
      COGNITO_TOKEN_ENDPOINT: 'https://auction-fixture.auth.ap-southeast-1.amazoncognito.com/oauth2/token',
      COGNITO_REDIRECT_URI: 'http://localhost:3000/api/auth/callback', WEB_ORIGIN: 'http://localhost:3000',
    };
    const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
    Object.assign(process.env, values);
    const safeError = new Error('SyntheticAccessDeniedMustNeverBeLogged');
    const kmsSend = jest.spyOn(KMSClient.prototype, 'send').mockImplementation(async () => { throw safeError; });
    const logger = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const app = await bootstrapInternal();
      try {
        const requestId = randomUUID();
        const response = await fetch(`http://127.0.0.1:${port}/internal/identity/login-attempts`, {
          method: 'POST', headers: { 'Content-Type': 'application/json',
            'x-internal-service-credential': values.INTERNAL_SERVICE_CREDENTIAL!, 'x-request-id': requestId },
          body: JSON.stringify({ binding: randomBytes(32).toString('base64url') }),
        });
        const body = await response.json() as { requestId: string };
        expect(response.status).toBe(500);
        expect(body.requestId).toBe(requestId);
        expect(response.headers.get('x-request-id')).toBe(requestId);
        const record = JSON.parse(String(logger.mock.calls.at(-1)?.[0]));
        expect(record).toMatchObject({ event: 'http.request.failed', requestId, status: 500,
          errorType: 'IdentityTokenCipherFailure', dependency: 'aws_kms', stage: 'encrypt',
          durationMs: expect.any(Number) });
        expect(String(logger.mock.calls.at(-1)?.[0])).not.toContain('SyntheticAccessDeniedMustNeverBeLogged');
        expect(kmsSend).toHaveBeenCalledTimes(1);

        const state = randomBytes(32).toString('base64url');
        const binding = randomBytes(32).toString('base64url');
        const malformedCiphertext = Buffer.alloc(33);
        malformedCiphertext[0] = 2;
        malformedCiphertext.writeUInt16BE(1, 1);
        await database.dataSource.query(`INSERT INTO identity.login_attempts
          (id, state_hash, binding_hash, encrypted_payload, key_version)
          VALUES ($1, $2, $3, $4, 2)`, [randomUUID(),
          createHash('sha256').update(state).digest('hex'),
          createHash('sha256').update(binding).digest('hex'), malformedCiphertext]);
        const decryptRequestId = randomUUID();
        const decryptResponse = await fetch(`http://127.0.0.1:${port}/internal/identity/callback`, {
          method: 'POST', headers: { 'Content-Type': 'application/json',
            'x-internal-service-credential': values.INTERNAL_SERVICE_CREDENTIAL!, 'x-request-id': decryptRequestId },
          body: JSON.stringify({ state, binding, code: 'synthetic-code' }),
        });
        const decryptBody = await decryptResponse.json() as { requestId: string };
        expect(decryptResponse.status).toBe(500);
        expect(decryptBody.requestId).toBe(decryptRequestId);
        const decryptRecord = JSON.parse(String(logger.mock.calls.at(-1)?.[0]));
        expect(decryptRecord).toMatchObject({ event: 'http.request.failed', requestId: decryptRequestId,
          status: 500, errorType: 'IdentityTokenCipherFailure', dependency: 'aws_kms', stage: 'decrypt',
          durationMs: expect.any(Number) });
        expect(String(logger.mock.calls.at(-1)?.[0])).not.toContain('SyntheticAccessDeniedMustNeverBeLogged');
        expect(kmsSend).toHaveBeenCalledTimes(2);
      } finally {
        await app.close();
      }
    } finally {
      logger.mockRestore();
      kmsSend.mockRestore();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await database.dispose();
    }
  }, 30000);
});
