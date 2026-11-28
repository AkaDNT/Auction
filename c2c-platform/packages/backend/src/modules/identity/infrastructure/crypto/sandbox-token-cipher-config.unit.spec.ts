import { assertIdentityTokenCipherConfig } from './identity-token-cipher.provider';

const validSandboxConfiguration: NodeJS.ProcessEnv = {
  IDENTITY_MODE: 'sandbox',
  AWS_REGION: 'ap-southeast-1',
  IDENTITY_AWS_PROFILE: 'auction-owner-login',
  IDENTITY_AWS_MFA_SERIAL: 'arn:aws:iam::955075461109:mfa/S003-auction-promax',
  IDENTITY_KMS_ROLE_ARN:
    'arn:aws:iam::955075461109:role/auction/auction-c2c-sandbox-identity-provider-verification',
  IDENTITY_KMS_KEY_ID:
    'arn:aws:kms:ap-southeast-1:955075461109:key/00000000-0000-0000-0000-000000000001',
};

describe('sandbox token cipher credential configuration', () => {
  it('accepts an explicit aws login source, MFA device, verification role and regional KMS key', () => {
    expect(() => assertIdentityTokenCipherConfig(validSandboxConfiguration)).not.toThrow();
  });

  it.each([
    ['AWS_ACCESS_KEY_ID', 'ASIA0000000000000000'],
    ['AWS_SECRET_ACCESS_KEY', 'temporary-secret-fixture'],
    ['AWS_SESSION_TOKEN', 'temporary-session-fixture'],
  ])('rejects static environment credential %s', (name, value) => {
    expect(() => assertIdentityTokenCipherConfig({
      ...validSandboxConfiguration,
      [name]: value,
    })).toThrow('Sandbox identity token cipher configuration is invalid.');
  });

  it('rejects an IAM role outside the dedicated same-account verification role', () => {
    expect(() => assertIdentityTokenCipherConfig({
      ...validSandboxConfiguration,
      IDENTITY_KMS_ROLE_ARN: 'arn:aws:iam::955075461109:role/AdministratorAccess',
    })).toThrow('Sandbox identity token cipher configuration is invalid.');
  });

  it('rejects a role and KMS key in different accounts', () => {
    expect(() => assertIdentityTokenCipherConfig({
      ...validSandboxConfiguration,
      IDENTITY_KMS_KEY_ID:
        'arn:aws:kms:ap-southeast-1:111122223333:key/00000000-0000-0000-0000-000000000001',
    })).toThrow('Sandbox identity token cipher configuration is invalid.');
  });
});
