import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import type { TokenCipher } from '../../application/ports/token-cipher';
import type { LoginAttemptSecrets } from '../../application/create-login-attempt';
import { createLoginAttemptSecrets } from '../../application/create-login-attempt';
import { createHash, randomUUID } from 'node:crypto';

export class StoreLoginAttempt {
  constructor(private readonly uow: TypeOrmUnitOfWork, private readonly cipher: TokenCipher) {}
  async execute(browserBinding: string): Promise<LoginAttemptSecrets> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(browserBinding)) throw new Error('Login browser binding is invalid.');
    const attempt = createLoginAttemptSecrets();
    const id = randomUUID();
    const bindingHash = createHash('sha256').update(browserBinding).digest('hex');
    const encrypted = await this.cipher.encrypt(Buffer.from(JSON.stringify({
      schemaVersion: 1, nonce: attempt.nonce, verifier: attempt.verifier,
    })), { purpose: 'login-attempt', attemptId: id, bindingHash });
    await this.uow.execute(async (manager) => {
      await manager.query(`INSERT INTO identity.login_attempts
        (id, state_hash, binding_hash, encrypted_payload, key_version)
        VALUES ($1, $2, $3, $4, $5)`, [id,
      createHash('sha256').update(attempt.state).digest('hex'), bindingHash,
      encrypted.ciphertext, encrypted.keyVersion]);
    });
    return attempt;
  }
}
