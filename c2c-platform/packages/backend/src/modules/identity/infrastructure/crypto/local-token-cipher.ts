import type { EncryptedTokens, TokenCipher, TokenCipherContext } from '../../application/ports/token-cipher';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export class LocalTokenCipher implements TokenCipher {
  private readonly keys: ReadonlyMap<number, Buffer>;
  constructor(keys: ReadonlyMap<number, Buffer>, private readonly currentVersion: number, mode: string) {
    if (mode !== 'local' || !keys.has(currentVersion) ||
        [...keys].some(([version, key]) => !Number.isSafeInteger(version) || version < 1 || key.length !== 32)) {
      throw new Error('Local token cipher configuration is invalid.');
    }
    this.keys = new Map([...keys].map(([version, key]) => [version, Buffer.from(key)]));
  }
  async encrypt(plaintext: Buffer, context: TokenCipherContext): Promise<EncryptedTokens> {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.keys.get(this.currentVersion)!, nonce);
    cipher.setAAD(aad(context, this.currentVersion));
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    // Versioned local format: format byte, 96-bit nonce, 128-bit authentication tag, payload.
    return {
      keyVersion: this.currentVersion,
      ciphertext: Buffer.concat([Buffer.from([1]), nonce, cipher.getAuthTag(), encrypted]),
    };
  }
  async decrypt(encrypted: EncryptedTokens, context: TokenCipherContext): Promise<Buffer> {
    try {
      const key = this.keys.get(encrypted.keyVersion);
      const bytes = encrypted.ciphertext;
      if (!key || bytes.length < 29 || bytes[0] !== 1) throw new Error();
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(1, 13));
      decipher.setAAD(aad(context, encrypted.keyVersion));
      decipher.setAuthTag(bytes.subarray(13, 29));
      return Buffer.concat([decipher.update(bytes.subarray(29)), decipher.final()]);
    } catch {
      throw new Error('Provider token decryption failed.');
    }
  }
}

function aad(context: TokenCipherContext, keyVersion: number): Buffer {
  if (context.purpose === 'login-attempt') {
    if (!context.attemptId || !context.bindingHash) throw new Error('Login cipher context is required.');
    return Buffer.from(JSON.stringify(['identity.login-attempt', 1, keyVersion, context.attemptId, context.bindingHash]));
  }
  if (!context.userId || !context.sessionId) throw new Error('Token cipher context is required.');
  return Buffer.from(JSON.stringify(['identity.provider-tokens', 1, keyVersion, context.userId, context.sessionId]));
}
