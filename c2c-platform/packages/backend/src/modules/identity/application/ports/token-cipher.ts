export type TokenCipherContext = { userId: string; sessionId: string; purpose?: 'provider-tokens' }
  | { purpose: 'login-attempt'; attemptId: string; bindingHash: string };
export type EncryptedTokens = { ciphertext: Buffer; keyVersion: number };

export interface TokenCipher {
  encrypt(plaintext: Buffer, context: TokenCipherContext): Promise<EncryptedTokens>;
  decrypt(encrypted: EncryptedTokens, context: TokenCipherContext): Promise<Buffer>;
}
