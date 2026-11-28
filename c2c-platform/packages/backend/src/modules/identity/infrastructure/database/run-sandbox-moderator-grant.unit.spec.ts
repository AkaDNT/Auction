import {
  assertSandboxModeratorGrantEnvironment,
} from './run-sandbox-moderator-grant';

describe('sandbox moderator grant command environment', () => {
  const valid = {
    IDENTITY_MODE: 'sandbox',
    NODE_ENV: 'development',
    SANDBOX_MODERATOR_GRANT_CONFIRMATION: 'GRANT MODERATOR TO ONLY ACTIVE SANDBOX COGNITO USER',
    SANDBOX_MODERATOR_GRANT_OPERATOR_REFERENCE: 'owner-approved-T04-sandbox-test',
    SANDBOX_MODERATOR_GRANT_REASON: 'Enable least-privilege Cognito step-up verification for the approved sandbox test account.',
    DATABASE_URL: 'postgres://auction_test:local-only@127.0.0.1:5433/auction_test_local',
    COGNITO_ISSUER: 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_Abc123',
  } satisfies NodeJS.ProcessEnv;

  it('accepts only the explicitly confirmed local sandbox target configuration', () => {
    expect(assertSandboxModeratorGrantEnvironment(valid)).toEqual({
      databaseUrl: valid.DATABASE_URL,
      cognitoIssuer: valid.COGNITO_ISSUER,
      operatorReference: valid.SANDBOX_MODERATOR_GRANT_OPERATOR_REFERENCE,
      reason: valid.SANDBOX_MODERATOR_GRANT_REASON,
    });
  });

  it.each([
    { ...valid, IDENTITY_MODE: 'local' },
    { ...valid, NODE_ENV: 'production' },
    { ...valid, SANDBOX_MODERATOR_GRANT_CONFIRMATION: '' },
    { ...valid, DATABASE_URL: 'postgres://user:secret@database.example.com/auction_test_local' },
    { ...valid, DATABASE_URL: 'postgres://user:secret@127.0.0.1:5433/auction' },
    { ...valid, COGNITO_ISSUER: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_other' },
    { ...valid, SANDBOX_MODERATOR_GRANT_REASON: ' ' },
  ])('fails closed for unsafe or incomplete configuration', (env) => {
    expect(() => assertSandboxModeratorGrantEnvironment(env)).toThrow();
  });
});
