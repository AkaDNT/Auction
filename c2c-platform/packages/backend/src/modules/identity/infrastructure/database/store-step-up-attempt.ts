import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import type { TokenCipher } from '../../application/ports/token-cipher';
import type { LoginAttemptSecrets } from '../../application/create-login-attempt';
import { createLoginAttemptSecrets } from '../../application/create-login-attempt';
import { createHash, randomUUID } from 'node:crypto';
import { InvalidSessionError } from '../../application/errors/session.errors';
import { verifySessionCsrf } from '../../application/verify-session-csrf';

export class StoreStepUpAttempt {
  constructor(private readonly uow: TypeOrmUnitOfWork, private readonly cipher: TokenCipher, private readonly origin: string) {}
  async execute(credential: string, origin: unknown, csrf: unknown, binding: string): Promise<LoginAttemptSecrets> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(credential) || !/^[A-Za-z0-9_-]{43}$/.test(binding)) throw new InvalidSessionError();
    const attempt = createLoginAttemptSecrets();
    const id = randomUUID();
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    const bindingHash = hash(binding);
    const encrypted = await this.cipher.encrypt(Buffer.from(JSON.stringify({ schemaVersion: 1,
      nonce: attempt.nonce, verifier: attempt.verifier })), { purpose: 'login-attempt', attemptId: id, bindingHash });
    await this.uow.execute(async manager => {
      const owners = await manager.query('SELECT user_id FROM identity.sessions WHERE credential_hash = $1', [hash(credential)]) as Array<{ user_id: string }>;
      if (!owners[0]) throw new InvalidSessionError();
      const accounts = await manager.query('SELECT account_status FROM identity.users WHERE id = $1 FOR SHARE', [owners[0].user_id]) as Array<{ account_status: string }>;
      if (accounts[0]?.account_status !== 'ACTIVE') throw new InvalidSessionError();
      await manager.query('SELECT id FROM identity.sessions WHERE credential_hash = $1 FOR SHARE', [hash(credential)]);
      const sessions = await manager.query(`SELECT id, csrf_token_hash FROM identity.sessions
        WHERE credential_hash = $1 AND revoked_at IS NULL AND absolute_expires_at > clock_timestamp()
          AND idle_expires_at > clock_timestamp()`, [hash(credential)]) as Array<{ id: string; csrf_token_hash: string | null }>;
      if (!sessions[0]) throw new InvalidSessionError();
      verifySessionCsrf(origin, this.origin, csrf, sessions[0].csrf_token_hash ?? '');
      await manager.query(`INSERT INTO identity.login_attempts (id, state_hash, binding_hash, encrypted_payload, key_version)
        VALUES ($1, $2, $3, $4, $5)`, [id, hash(attempt.state), bindingHash, encrypted.ciphertext, encrypted.keyVersion]);
      await manager.query('INSERT INTO identity.step_up_attempts (attempt_id, session_id) VALUES ($1, $2)', [id, sessions[0].id]);
    });
    return attempt;
  }
}
