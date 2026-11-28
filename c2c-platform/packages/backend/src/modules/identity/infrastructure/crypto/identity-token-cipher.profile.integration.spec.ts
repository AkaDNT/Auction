import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { IdentityTokenCipherProvider } from './identity-token-cipher.provider';

const profile = 'auction-owner-login';
const expectedMfaSerial = 'arn:aws:iam::955075461109:mfa/S003-auction-promax';
const roleArn =
  'arn:aws:iam::955075461109:role/auction/auction-c2c-sandbox-identity-provider-verification';

describe('sandbox AWS profile credential integration', () => {
  const originalEnvironment = new Map<string, string | undefined>();
  let directory: string;
  let configPath: string;
  let credentialsPath: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'auction-aws-profile-'));
    configPath = path.join(directory, 'config');
    credentialsPath = path.join(directory, 'credentials');
    for (const name of ['AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE']) {
      originalEnvironment.set(name, process.env[name]);
    }
    process.env.AWS_CONFIG_FILE = configPath;
    process.env.AWS_SHARED_CREDENTIALS_FILE = credentialsPath;
    await writeFile(credentialsPath, [
      '[fixture-source]',
      'aws_access_key_id = ASIA0000000000000000',
      'aws_secret_access_key = test-only-fixture-secret',
      '',
    ].join('\n'));
  });

  afterEach(async () => {
    for (const [name, value] of originalEnvironment) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    originalEnvironment.clear();
    await rm(directory, { recursive: true, force: true });
  });

  async function resolveConfiguredProfile(mfaSerial: string): Promise<void> {
    await writeFile(configPath, [
      `[profile ${profile}]`,
      'region = ap-southeast-1',
      `role_arn = ${roleArn}`,
      'source_profile = fixture-source',
      `mfa_serial = ${mfaSerial}`,
      'role_session_name = auction-profile-fixture',
      '',
    ].join('\n'));

    const environment: NodeJS.ProcessEnv = {
      IDENTITY_MODE: 'sandbox',
      AWS_REGION: 'ap-southeast-1',
      IDENTITY_AWS_PROFILE: profile,
      IDENTITY_AWS_MFA_SERIAL: expectedMfaSerial,
      IDENTITY_KMS_ROLE_ARN: roleArn,
      IDENTITY_KMS_KEY_ID:
        'arn:aws:kms:ap-southeast-1:955075461109:key/00000000-0000-0000-0000-000000000001',
    };
    const provider = new IdentityTokenCipherProvider(environment);
    try {
      const kms = (provider as unknown as { kms?: { config: { credentials: () => Promise<unknown> } } }).kms;
      if (!kms) throw new Error('Expected the sandbox KMS client to be registered.');
      await kms.config.credentials();
    } finally {
      await provider.onApplicationShutdown();
    }
  }

  it('rejects a profile whose MFA serial differs from the approved device before STS', async () => {
    await expect(resolveConfiguredProfile(
      'arn:aws:iam::955075461109:mfa/unapproved-device',
    )).rejects.toThrow('Sandbox AWS profile MFA device does not match the approved device.');
  });

  it('requires interactive MFA when the configured profile needs role assumption', async () => {
    await expect(resolveConfiguredProfile(expectedMfaSerial)).rejects.toThrow(
      'Interactive MFA input is required for sandbox AWS credentials.',
    );
  });
});
