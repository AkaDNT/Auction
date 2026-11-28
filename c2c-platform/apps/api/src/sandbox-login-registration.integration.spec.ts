import { CompleteLoginCallback } from '@repo/backend';
import { ReadOwnSellerProfile } from '../../../packages/backend/src/modules/seller/infrastructure/database/read-own-seller-profile';
import { bootstrapInternal } from './internal-main';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { createDisposableTestDatabase } from '../../../packages/backend/test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../packages/backend/src/infrastructure/database/migration-runner';
import { IdentityTokenCipherProvider } from '../../../packages/backend/src/modules/identity/infrastructure/crypto/identity-token-cipher.provider';

describe('Cognito and KMS sandbox runtime registration', () => {
  it('wires the production login callback to PostgreSQL and the KMS envelope cipher', async () => {
    const database = await createDisposableTestDatabase();
    await runMigrationsWithAdvisoryLock(database.dataSource);
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const values: NodeJS.ProcessEnv = {
      DATABASE_URL: (database.dataSource.options as { url: string }).url,
      INTERNAL_API_PORT: String(port),
      IDENTITY_MODE: 'sandbox',
      INTERNAL_SERVICE_CREDENTIAL: 's'.repeat(43),
      AWS_REGION: 'ap-southeast-1',
      IDENTITY_AWS_PROFILE: 'auction-c2c-provider-verification',
      IDENTITY_AWS_MFA_SERIAL: 'arn:aws:iam::955075461109:mfa/s003-owner-console',
      IDENTITY_KMS_ROLE_ARN: 'arn:aws:iam::955075461109:role/auction/auction-c2c-sandbox-identity-provider-verification',
      AWS_ENDPOINT_URL: '',
      AWS_ENDPOINT_URL_KMS: '',
      IDENTITY_KMS_KEY_ID: 'arn:aws:kms:ap-southeast-1:955075461109:key/00000000-0000-0000-0000-000000000001',
      COGNITO_ISSUER: 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture',
      COGNITO_CLIENT_ID: 'fixtureclient',
      COGNITO_JWKS_URI: 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture/.well-known/jwks.json',
      COGNITO_TOKEN_ENDPOINT: 'https://auction-fixture.auth.ap-southeast-1.amazoncognito.com/oauth2/token',
      COGNITO_REDIRECT_URI: 'http://localhost:3000/api/auth/callback',
      WEB_ORIGIN: 'http://localhost:3000',
    };
    const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
    Object.assign(process.env, values);
    try {
      const app = await bootstrapInternal();
      try {
        expect(app.get(CompleteLoginCallback)).toBeInstanceOf(CompleteLoginCallback);
        expect(app.get(ReadOwnSellerProfile)).toBeInstanceOf(ReadOwnSellerProfile);
        expect(app.get(IdentityTokenCipherProvider).adapterType).toBe('kms');
      } finally {
        await app.close();
      }
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await database.dispose();
    }
  }, 30000);
});
