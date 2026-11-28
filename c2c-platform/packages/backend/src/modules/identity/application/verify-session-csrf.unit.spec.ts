import { createHash, randomBytes } from 'node:crypto';
import { verifySessionCsrf } from './verify-session-csrf';

describe('Session synchronizer CSRF and exact origin policy', () => {
  const token = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(token).digest('hex');
  const origin = 'https://auction.example';
  it('accepts exact origin and the session-bound synchronizer token', () => {
    expect(() => verifySessionCsrf(origin, origin, token, hash)).not.toThrow();
  });
  it.each([undefined, 'null', 'https://auction.example.attacker.test',
    'https://sub.auction.example', 'http://auction.example', 'https://auction.example/path'])
  ('rejects missing or non-exact origin', (supplied) => {
    expect(() => verifySessionCsrf(supplied, origin, token, hash)).toThrow('CSRF verification failed.');
  });
  it.each([undefined, '', 'wrong', [token]])('rejects invalid synchronizer token', (supplied) => {
    expect(() => verifySessionCsrf(origin, origin, supplied, hash)).toThrow('CSRF verification failed.');
  });
});
