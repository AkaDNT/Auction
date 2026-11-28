import { assertSandboxProviderConfig } from './sandbox-provider-config';

const valid: NodeJS.ProcessEnv = {
  IDENTITY_MODE: 'sandbox',
  AWS_REGION: 'ap-southeast-1',
  COGNITO_ISSUER: 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_x30p1mVeG',
  COGNITO_JWKS_URI: 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_x30p1mVeG/.well-known/jwks.json',
  COGNITO_CLIENT_ID: '6p3q3nitv21jbmm0jcad6c31c9',
  COGNITO_TOKEN_ENDPOINT: 'https://auction-c2c-sandbox-955075461109.auth.ap-southeast-1.amazoncognito.com/oauth2/token',
  COGNITO_REDIRECT_URI: 'http://localhost:3000/api/auth/callback',
  WEB_ORIGIN: 'http://localhost:3000',
};

describe('Cognito sandbox provider configuration', () => {
  it('accepts the deployed pool region, canonical JWKS, managed-login domain and local callback', () => {
    expect(() => assertSandboxProviderConfig(valid)).not.toThrow();
  });

  it.each([
    { COGNITO_TOKEN_ENDPOINT: 'https://attacker.example/oauth2/token' },
    { COGNITO_TOKEN_ENDPOINT: 'https://auction-fixture.auth.us-east-1.amazoncognito.com/oauth2/token' },
    { COGNITO_JWKS_URI: 'http://127.0.0.1:9297/jwks' },
    { COGNITO_REDIRECT_URI: 'https://attacker.example/api/auth/callback' },
    { COGNITO_CLIENT_ID: '' },
  ])('rejects provider overrides outside the approved sandbox boundary: %j', (override) => {
    expect(() => assertSandboxProviderConfig({ ...valid, ...override })).toThrow(
      'Sandbox Cognito provider configuration is invalid.',
    );
  });
});
