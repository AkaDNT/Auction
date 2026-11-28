export type LoginAttemptSecrets = {
  state: string; nonce: string; verifier: string; challenge: string;
};

export function createLoginAttemptSecrets(): LoginAttemptSecrets {
  const state = randomBytes(32).toString('base64url');
  const nonce = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  return { state, nonce, verifier,
    challenge: createHash('sha256').update(verifier).digest('base64url') };
}
import { createHash, randomBytes } from 'node:crypto';
