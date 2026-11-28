import { randomBytes } from 'node:crypto';
import { DataSource } from 'typeorm';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { createLocalLoginCallback } from './create-local-login-callback';

describe('Local callback factory fail-closed configuration', () => {
  const uow = new TypeOrmUnitOfWork(new DataSource({ type: 'postgres' }));
  const key = randomBytes(32).toString('base64');
  const env = { IDENTITY_MODE: 'local', IDENTITY_LOCAL_KEY: key,
    COGNITO_ISSUER: 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture',
    COGNITO_CLIENT_ID: 'fixture', COGNITO_JWKS_URI: 'http://127.0.0.1:9999/jwks',
    COGNITO_TOKEN_ENDPOINT: 'http://127.0.0.1:9999/oauth2/token',
    COGNITO_REDIRECT_URI: 'http://localhost:3000/api/auth/callback' };
  it('rejects noncanonical base64 even if decoding produces 32 bytes', () => {
    expect(() => createLocalLoginCallback(uow, { ...env, IDENTITY_LOCAL_KEY: `${key}!!!` }))
      .toThrow('Local identity key is invalid.');
  });
  it('rejects deployed mode and missing config before opening connections', () => {
    expect(() => createLocalLoginCallback(uow, { ...env, IDENTITY_MODE: 'production' })).toThrow();
    expect(() => createLocalLoginCallback(uow, { ...env, IDENTITY_LOCAL_KEY: '' })).toThrow();
    expect(() => createLocalLoginCallback(uow, { ...env, COGNITO_CLIENT_ID: '' })).toThrow();
  });
});
