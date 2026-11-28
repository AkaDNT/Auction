import { IdentityTokenCipherProvider } from './identity-token-cipher.provider';

const sandboxEnvironment: NodeJS.ProcessEnv = {
  IDENTITY_MODE: 'sandbox',
  AWS_REGION: 'ap-southeast-1',
  IDENTITY_AWS_PROFILE: 'auction-c2c-provider-verification',
  IDENTITY_AWS_MFA_SERIAL: 'arn:aws:iam::955075461109:mfa/S003-auction-promax',
  IDENTITY_KMS_ROLE_ARN: 'arn:aws:iam::955075461109:role/auction/auction-c2c-sandbox-identity-provider-verification',
  IDENTITY_KMS_KEY_ID: 'arn:aws:kms:ap-southeast-1:955075461109:key/00000000-0000-0000-0000-000000000001',
};

describe('Identity token cipher runtime provider', () => {
  it('selects the KMS adapter when sandbox uses the named MFA role profile', async () => {
    const provider = new IdentityTokenCipherProvider(sandboxEnvironment);
    expect(provider.adapterType).toBe('kms');
    await provider.onApplicationShutdown();
  });

  it.each(['AWS_ENDPOINT_URL', 'AWS_ENDPOINT_URL_KMS', 'AWS_ENDPOINT_URL_COGNITO_IDP'])(
    'refuses endpoint override %s so sandbox cannot silently use an emulator or proxy',
    (endpointVariable) => {
      expect(() => new IdentityTokenCipherProvider({ ...sandboxEnvironment,
        [endpointVariable]: 'https://127.0.0.1:9297' })).toThrow(
        'Sandbox AWS endpoint overrides are forbidden.',
      );
    },
  );
});
