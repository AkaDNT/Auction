import {
  GenerateDataKeyCommand,
  type GenerateDataKeyCommandOutput,
  type KMSClient,
} from '@aws-sdk/client-kms';
import { randomBytes } from 'node:crypto';

import { KmsEnvelopeTokenCipher } from './kms-envelope-token-cipher';
import { createDeployedTokenCipher } from './create-deployed-token-cipher';

class GenerateDataKeyClient {
  readonly commands: GenerateDataKeyCommand[] = [];

  async send(command: GenerateDataKeyCommand): Promise<GenerateDataKeyCommandOutput> {
    this.commands.push(command);
    return {
      Plaintext: randomBytes(32),
      CiphertextBlob: randomBytes(48),
      KeyId: command.input.KeyId,
      $metadata: {},
    };
  }
}

const deployedEnvironment = {
  IDENTITY_MODE: 'sandbox',
  AWS_REGION: 'ap-southeast-1',
  IDENTITY_KMS_KEY_ID: 'arn:aws:kms:ap-southeast-1:111111111111:key/01234567-89ab-cdef-0123-456789abcdef',
};

describe('deployed identity token cipher composition', () => {
  it('constructs the KMS adapter from deployed configuration and the supplied SDK boundary', async () => {
    const kms = new GenerateDataKeyClient();

    const cipher = createDeployedTokenCipher(
      deployedEnvironment,
      kms as unknown as KMSClient,
    );

    expect(cipher).toBeInstanceOf(KmsEnvelopeTokenCipher);
    await cipher.encrypt(Buffer.from('provider-token-fixture'), {
      purpose: 'provider-tokens',
      userId: '11111111-1111-4111-8111-111111111111',
      sessionId: '22222222-2222-4222-8222-222222222222',
    });
    expect(kms.commands).toHaveLength(1);
    expect(kms.commands[0].input.KeyId).toBe(deployedEnvironment.IDENTITY_KMS_KEY_ID);
    expect(kms.commands[0].input.EncryptionContext?.environment).toBe('sandbox');
  });

  it.each([
    [{ ...deployedEnvironment, IDENTITY_MODE: 'local' }],
    [{ ...deployedEnvironment, IDENTITY_MODE: 'development' }],
    [{ ...deployedEnvironment, AWS_REGION: '' }],
    [{ ...deployedEnvironment, IDENTITY_KMS_KEY_ID: '' }],
    [{ ...deployedEnvironment, IDENTITY_KMS_KEY_ID: 'arn:aws:kms:us-east-1:111111111111:key/fixture' }],
    [{ ...deployedEnvironment, IDENTITY_LOCAL_KEY: randomBytes(32).toString('base64') }],
  ])('fails closed for invalid or local deployed configuration', (environment) => {
    expect(() => createDeployedTokenCipher(
      environment,
      new GenerateDataKeyClient() as unknown as KMSClient,
    )).toThrow('Deployed identity token cipher configuration is invalid.');
  });
});
