import type { OnApplicationShutdown } from '@nestjs/common';
import { KMSClient } from '@aws-sdk/client-kms';

import type { TokenCipher, TokenCipherContext, EncryptedTokens } from '../../application/ports/token-cipher';
import { LocalTokenCipher } from './local-token-cipher';
import { createDeployedTokenCipher } from './create-deployed-token-cipher';
import { createIdentityAwsCredentialsProvider, type IdentityAwsCredentialsProvider } from '../../../../infrastructure/aws/identity-aws-credentials';

/** Validates configuration without constructing SDK clients or contacting providers. */
export function assertIdentityTokenCipherConfig(environment: NodeJS.ProcessEnv): void {
  const mode = environment.IDENTITY_MODE;
  if (mode === 'local') {
    const encodedKey = environment.IDENTITY_LOCAL_KEY?.trim() ?? '';
    const key = Buffer.from(encodedKey, 'base64');
    if (key.length !== 32 || key.toString('base64') !== encodedKey) {
      throw new Error('Local identity key is invalid.');
    }
    return;
  }
  if (mode !== 'sandbox') throw new Error('Identity encryption configuration is invalid.');

  const region = environment.AWS_REGION?.trim() ?? '';
  if (Object.entries(environment).some(([name, value]) =>
    (name === 'AWS_ENDPOINT_URL' || name.startsWith('AWS_ENDPOINT_URL_')) && Boolean(value?.trim()))) {
    throw new Error('Sandbox AWS endpoint overrides are forbidden.');
  }
  const profile = environment.IDENTITY_AWS_PROFILE?.trim() ?? '';
  const mfaSerial = environment.IDENTITY_AWS_MFA_SERIAL?.trim() ?? '';
  const roleArn = environment.IDENTITY_KMS_ROLE_ARN?.trim() ?? '';
  const keyId = environment.IDENTITY_KMS_KEY_ID?.trim() ?? '';
  const keyArn = /^arn:aws:kms:([a-z0-9-]+):(\d{12}):key\/[0-9a-f-]{36}$/.exec(keyId);
  const roleMatch = /^arn:aws:iam::(\d{12}):role\/auction\/auction-c2c-sandbox-identity-provider-verification$/.exec(roleArn);
  const mfaMatch = /^arn:aws:iam::(\d{12}):mfa\/[A-Za-z0-9+=,.@_-]+$/.exec(mfaSerial);
  const hasStaticCredentials = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']
    .some((name) => Boolean(environment[name]?.trim()));
  if (!/^[a-z]{2}(?:-[a-z]+)+-\d$/.test(region) ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(profile) || !roleMatch || !mfaMatch ||
      !keyArn || keyArn[1] !== region || roleMatch[1] !== keyArn[2] || mfaMatch[1] !== keyArn[2] ||
      hasStaticCredentials || environment.IDENTITY_LOCAL_KEY?.trim()) {
    throw new Error('Sandbox identity token cipher configuration is invalid.');
  }
}

/** Selects the encryption adapter only at the Nest composition root. */
export class IdentityTokenCipherProvider implements TokenCipher, OnApplicationShutdown {
  private readonly adapter: TokenCipher;
  private readonly kms?: KMSClient;

  constructor(environment: NodeJS.ProcessEnv, credentials?: IdentityAwsCredentialsProvider) {
    assertIdentityTokenCipherConfig(environment);
    const mode = environment.IDENTITY_MODE;
    if (mode === 'local') {
      const encodedKey = environment.IDENTITY_LOCAL_KEY?.trim() ?? '';
      const key = Buffer.from(encodedKey, 'base64');
      this.adapter = new LocalTokenCipher(new Map([[1, key]]), 1, 'local');
      return;
    }

    const region = environment.AWS_REGION?.trim() ?? '';
    const profile = environment.IDENTITY_AWS_PROFILE!.trim();
    const mfaSerial = environment.IDENTITY_AWS_MFA_SERIAL!.trim();
    this.kms = new KMSClient({
      region,
      maxAttempts: 2,
      credentials: credentials ?? createIdentityAwsCredentialsProvider(profile, mfaSerial),
    });
    this.adapter = createDeployedTokenCipher(environment, this.kms);
  }

  async encrypt(plaintext: Buffer, context: TokenCipherContext): Promise<EncryptedTokens> {
    return this.adapter.encrypt(plaintext, context);
  }

  async decrypt(encrypted: EncryptedTokens, context: TokenCipherContext): Promise<Buffer> {
    return this.adapter.decrypt(encrypted, context);
  }

  async onApplicationShutdown(): Promise<void> {
    this.kms?.destroy();
  }

  get adapterType(): 'local' | 'kms' {
    return this.kms ? 'kms' : 'local';
  }
}
