import type { TokenCipher } from '../../application/ports/token-cipher';
import type { ConsumeLoginAttempt } from './consume-login-attempt';
import { createHash } from 'node:crypto';
import { InvalidLoginAttemptError } from '../../application/errors/login-attempt.errors';

export class ResolveLoginAttempt {
  constructor(private readonly consume: ConsumeLoginAttempt, private readonly cipher: TokenCipher) {}
  async execute(state: string, binding: string): Promise<{ attemptId: string; nonce: string; verifier: string }> {
    const consumed = await this.consume.execute(state, binding);
    if (!consumed) throw new InvalidLoginAttemptError();
    const bytes = await this.cipher.decrypt(consumed, { purpose: 'login-attempt',
      attemptId: consumed.attemptId, bindingHash: createHash('sha256').update(binding).digest('hex') });
    let parsed: unknown;
    try { parsed = JSON.parse(bytes.toString('utf8')); } catch { throw new Error('Login attempt payload is invalid.'); }
    if (!parsed || typeof parsed !== 'object') throw new Error('Login attempt payload is invalid.');
    const data = parsed as Record<string, unknown>;
    if (data.schemaVersion !== 1 || typeof data.nonce !== 'string' || typeof data.verifier !== 'string' ||
        !/^[A-Za-z0-9_-]{43}$/.test(data.nonce) || !/^[A-Za-z0-9_-]{43}$/.test(data.verifier)) {
      throw new Error('Login attempt payload is invalid.');
    }
    return { attemptId: consumed.attemptId, nonce: data.nonce, verifier: data.verifier };
  }
}
