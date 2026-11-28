import {
  DecryptCommand,
  GenerateDataKeyCommand,
  type DecryptCommandOutput,
  type GenerateDataKeyCommandOutput,
  type KMSClient,
} from '@aws-sdk/client-kms';
import { randomBytes } from 'node:crypto';

import type { TokenCipherContext } from '../../application/ports/token-cipher';
import { IdentityTokenCipherFailure } from '../../application/errors/identity-token-cipher.errors';
import { KmsEnvelopeTokenCipher } from './kms-envelope-token-cipher';

type StoredDataKey = { context: Record<string, string>; plaintext: Buffer };

class FakeKmsClient {
  readonly commands: Array<GenerateDataKeyCommand | DecryptCommand> = [];
  readonly returnedPlaintexts: Uint8Array[] = [];
  private readonly keys = new Map<string, StoredDataKey>();

  async send(command: GenerateDataKeyCommand | DecryptCommand): Promise<GenerateDataKeyCommandOutput | DecryptCommandOutput> {
    this.commands.push(command);
    if (command instanceof GenerateDataKeyCommand) {
      const plaintext = randomBytes(32);
      const ciphertext = randomBytes(48);
      this.keys.set(ciphertext.toString('base64'), {
        context: { ...command.input.EncryptionContext },
        plaintext: Buffer.from(plaintext),
      });
      this.returnedPlaintexts.push(plaintext);
      return { Plaintext: plaintext, CiphertextBlob: ciphertext, KeyId: command.input.KeyId, $metadata: {} };
    }
    const ciphertext = Buffer.from(command.input.CiphertextBlob ?? []);
    const stored = this.keys.get(ciphertext.toString('base64'));
    if (!stored || JSON.stringify(stored.context) !== JSON.stringify(command.input.EncryptionContext)) {
      throw new Error('InvalidCiphertextException: fixture detail must not escape');
    }
    const plaintext = Buffer.from(stored.plaintext);
    this.returnedPlaintexts.push(plaintext);
    return { Plaintext: plaintext, $metadata: {} };
  }
}

const providerContext: TokenCipherContext = {
  purpose: 'provider-tokens',
  userId: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
};

describe('KMS envelope token cipher', () => {
  it('uses a fresh AES-256 data key and binds the envelope to non-secret identity context', async () => {
    const kms = new FakeKmsClient();
    const cipher = new KmsEnvelopeTokenCipher(
      kms as unknown as KMSClient,
      'arn:aws:kms:ap-southeast-1:111111111111:key/fixture',
      'sandbox',
    );

    const first = await cipher.encrypt(Buffer.from('provider-token-fixture'), providerContext);
    const second = await cipher.encrypt(Buffer.from('provider-token-fixture'), providerContext);

    expect(first.keyVersion).toBe(2);
    expect(first.ciphertext.equals(second.ciphertext)).toBe(false);
    expect(await cipher.decrypt(first, providerContext)).toEqual(Buffer.from('provider-token-fixture'));
    expect(kms.returnedPlaintexts.every((key) => key.every((byte) => byte === 0))).toBe(true);
    expect(kms.commands[0]).toBeInstanceOf(GenerateDataKeyCommand);
    expect((kms.commands[0] as GenerateDataKeyCommand).input).toEqual({
      KeyId: 'arn:aws:kms:ap-southeast-1:111111111111:key/fixture',
      KeySpec: 'AES_256',
      EncryptionContext: {
        application: 'auction-c2c',
        component: 'identity',
        environment: 'sandbox',
        purpose: 'provider-tokens',
        schemaVersion: '1',
        sessionId: providerContext.sessionId,
        userId: providerContext.userId,
      },
    });
  });

  it('rejects a different context and tampered payload without leaking KMS details', async () => {
    const kms = new FakeKmsClient();
    const cipher = new KmsEnvelopeTokenCipher(kms as unknown as KMSClient, 'alias/auction-c2c-sandbox-identity', 'sandbox');
    const encrypted = await cipher.encrypt(Buffer.from('fixture'), providerContext);

    const contextFailure = cipher.decrypt(encrypted, { ...providerContext, sessionId: 'different' });
    await expect(contextFailure).rejects.toBeInstanceOf(IdentityTokenCipherFailure);
    await expect(contextFailure).rejects.toMatchObject({
      dependency: 'aws_kms', operation: 'decrypt', durationMs: expect.any(Number),
    });
    const tampered = Buffer.from(encrypted.ciphertext);
    tampered[tampered.length - 1] ^= 1;
    await expect(cipher.decrypt({ ...encrypted, ciphertext: tampered }, providerContext))
      .rejects.toThrow('Provider token decryption failed.');
  });

  it('fails closed for invalid production configuration', () => {
    const kms = new FakeKmsClient();
    expect(() => new KmsEnvelopeTokenCipher(kms as unknown as KMSClient, '', 'sandbox')).toThrow();
    expect(() => new KmsEnvelopeTokenCipher(kms as unknown as KMSClient, 'alias/key', 'local')).toThrow();
  });
});
