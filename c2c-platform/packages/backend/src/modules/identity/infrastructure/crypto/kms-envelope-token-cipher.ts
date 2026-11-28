import { DecryptCommand, GenerateDataKeyCommand, type KMSClient } from '@aws-sdk/client-kms';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import type { EncryptedTokens, TokenCipher, TokenCipherContext } from '../../application/ports/token-cipher';
import { IdentityTokenCipherFailure } from '../../application/errors/identity-token-cipher.errors';

const formatVersion = 2;
const fixedHeaderLength = 31;

export class KmsEnvelopeTokenCipher implements TokenCipher {
  constructor(
    private readonly kms: KMSClient,
    private readonly keyId: string,
    private readonly environment: string,
  ) {
    if (!keyId.trim() || !/^(sandbox|staging|production)$/.test(environment)) {
      throw new Error('KMS token cipher configuration is invalid.');
    }
  }

  async encrypt(plaintext: Buffer, context: TokenCipherContext): Promise<EncryptedTokens> {
    const encryptionContext = kmsContext(this.environment, context);
    let dataKey: Buffer | undefined;
    try {
      const startedAt = performance.now();
      let generated;
      try {
        generated = await this.kms.send(new GenerateDataKeyCommand({
          KeyId: this.keyId,
          KeySpec: 'AES_256',
          EncryptionContext: encryptionContext,
        }));
      } catch {
        throw new IdentityTokenCipherFailure('encrypt', Math.max(0, performance.now() - startedAt));
      }
      if (!generated.Plaintext || generated.Plaintext.length !== 32 || !generated.CiphertextBlob?.length ||
          generated.CiphertextBlob.length > 65_535) {
        throw new Error('KMS returned an invalid data key.');
      }
      dataKey = Buffer.from(generated.Plaintext);
      generated.Plaintext.fill(0);
      const encryptedDataKey = Buffer.from(generated.CiphertextBlob);
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', dataKey, nonce);
      cipher.setAAD(aad(encryptionContext));
      const payload = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const keyLength = Buffer.allocUnsafe(2);
      keyLength.writeUInt16BE(encryptedDataKey.length);
      return {
        keyVersion: formatVersion,
        ciphertext: Buffer.concat([
          Buffer.from([formatVersion]),
          keyLength,
          nonce,
          cipher.getAuthTag(),
          encryptedDataKey,
          payload,
        ]),
      };
    } catch (error) {
      if (error instanceof IdentityTokenCipherFailure) throw error;
      throw new Error('Provider token encryption failed.');
    } finally {
      dataKey?.fill(0);
    }
  }

  async decrypt(encrypted: EncryptedTokens, context: TokenCipherContext): Promise<Buffer> {
    const encryptionContext = kmsContext(this.environment, context);
    let dataKey: Buffer | undefined;
    try {
      const bytes = encrypted.ciphertext;
      if (encrypted.keyVersion !== formatVersion || bytes.length <= fixedHeaderLength || bytes[0] !== formatVersion) {
        throw new Error('Unsupported encrypted token format.');
      }
      const encryptedKeyLength = bytes.readUInt16BE(1);
      const payloadOffset = fixedHeaderLength + encryptedKeyLength;
      if (encryptedKeyLength === 0 || payloadOffset >= bytes.length) throw new Error('Invalid encrypted token envelope.');
      const startedAt = performance.now();
      let decrypted;
      try {
        decrypted = await this.kms.send(new DecryptCommand({
          KeyId: this.keyId,
          CiphertextBlob: bytes.subarray(fixedHeaderLength, payloadOffset),
          EncryptionContext: encryptionContext,
        }));
      } catch {
        throw new IdentityTokenCipherFailure('decrypt', Math.max(0, performance.now() - startedAt));
      }
      if (!decrypted.Plaintext || decrypted.Plaintext.length !== 32) throw new Error('KMS returned an invalid data key.');
      dataKey = Buffer.from(decrypted.Plaintext);
      decrypted.Plaintext.fill(0);
      const decipher = createDecipheriv('aes-256-gcm', dataKey, bytes.subarray(3, 15));
      decipher.setAAD(aad(encryptionContext));
      decipher.setAuthTag(bytes.subarray(15, 31));
      return Buffer.concat([decipher.update(bytes.subarray(payloadOffset)), decipher.final()]);
    } catch (error) {
      if (error instanceof IdentityTokenCipherFailure) throw error;
      throw new Error('Provider token decryption failed.');
    } finally {
      dataKey?.fill(0);
    }
  }
}

function kmsContext(environment: string, context: TokenCipherContext): Record<string, string> {
  const common = {
    application: 'auction-c2c',
    component: 'identity',
    environment,
    purpose: context.purpose ?? 'provider-tokens',
    schemaVersion: '1',
  };
  if (context.purpose === 'login-attempt') {
    if (!context.attemptId || !context.bindingHash) throw new Error('Login cipher context is required.');
    return { ...common, attemptId: context.attemptId, bindingHash: context.bindingHash };
  }
  if (!context.userId || !context.sessionId) throw new Error('Token cipher context is required.');
  return { ...common, sessionId: context.sessionId, userId: context.userId };
}

function aad(context: Record<string, string>): Buffer {
  return Buffer.from(JSON.stringify(Object.entries(context)));
}
