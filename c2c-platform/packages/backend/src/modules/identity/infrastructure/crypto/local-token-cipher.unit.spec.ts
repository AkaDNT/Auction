import { randomBytes } from 'node:crypto';
import { LocalTokenCipher } from './local-token-cipher';

describe('Local token cipher using real authenticated encryption', () => {
  const context = { userId: 'user-a', sessionId: 'session-a' };
  const key = randomBytes(32);
  it('encrypts with fresh nonces and binds ciphertext to session and user', async () => {
    const cipher = new LocalTokenCipher(new Map([[1, key]]), 1, 'local');
    const plaintext = Buffer.from('fixture-refresh-token');
    const first = await cipher.encrypt(plaintext, context);
    const second = await cipher.encrypt(plaintext, context);
    expect(first.ciphertext.equals(second.ciphertext)).toBe(false);
    expect(first.ciphertext.includes(plaintext)).toBe(false);
    expect(await cipher.decrypt(first, context)).toEqual(plaintext);
    await expect(cipher.decrypt(first, { ...context, sessionId: 'other' })).rejects.toThrow();
    await expect(cipher.decrypt(first, { ...context, userId: 'other' })).rejects.toThrow();
    const tampered = Buffer.from(first.ciphertext);
    tampered[tampered.length - 1] ^= 1;
    await expect(cipher.decrypt({ ...first, ciphertext: tampered }, context)).rejects.toThrow();
  });
  it('supports previous keys during rotation and rejects wrong or unknown keys', async () => {
    const previous = new LocalTokenCipher(new Map([[1, key]]), 1, 'local');
    const encrypted = await previous.encrypt(Buffer.from('fixture'), context);
    const rotated = new LocalTokenCipher(new Map([[1, key], [2, randomBytes(32)]]), 2, 'local');
    expect(await rotated.decrypt(encrypted, context)).toEqual(Buffer.from('fixture'));
    expect((await rotated.encrypt(Buffer.from('fixture'), context)).keyVersion).toBe(2);
    await expect(previous.decrypt({ ...encrypted, keyVersion: 99 }, context)).rejects.toThrow();
    await expect(new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local')
      .decrypt(encrypted, context)).rejects.toThrow();
  });
  it('rejects deployed use and invalid key configuration', () => {
    expect(() => new LocalTokenCipher(new Map([[1, key]]), 1, 'production')).toThrow();
    expect(() => new LocalTokenCipher(new Map([[1, key]]), 1, 'staging')).toThrow();
    expect(() => new LocalTokenCipher(new Map([[1, Buffer.alloc(16)]]), 1, 'local')).toThrow();
    expect(() => new LocalTokenCipher(new Map([[1, key]]), 2, 'local')).toThrow();
  });
  it('separates login-attempt encryption from provider-token encryption', async () => {
    const cipher = new LocalTokenCipher(new Map([[1, key]]), 1, 'local');
    const login = { purpose: 'login-attempt' as const, attemptId: 'attempt', bindingHash: 'browser' };
    const encrypted = await cipher.encrypt(Buffer.from('pkce-fixture'), login);
    expect(await cipher.decrypt(encrypted, login)).toEqual(Buffer.from('pkce-fixture'));
    await expect(cipher.decrypt(encrypted, context)).rejects.toThrow();
    await expect(cipher.decrypt(encrypted, { ...login, bindingHash: 'different' })).rejects.toThrow();
  });
});
