import { createHash } from 'node:crypto';
import { createLoginAttemptSecrets } from './create-login-attempt';

describe('Login attempt PKCE correlation secrets', () => {
  it('generates independent state, nonce and PKCE verifier with an S256 challenge', () => {
    const first = createLoginAttemptSecrets();
    const second = createLoginAttemptSecrets();
    for (const value of [first.state, first.nonce, first.verifier]) {
      expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    }
    expect(new Set([first.state, first.nonce, first.verifier, second.state, second.nonce, second.verifier]).size).toBe(6);
    expect(first.challenge).toBe(createHash('sha256').update(first.verifier).digest('base64url'));
  });
});
