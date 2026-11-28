import { randomBytes } from 'node:crypto';
import { LocalServiceAuth } from './local-service-auth';

describe('Local BFF service credential boundary', () => {
  const credential = randomBytes(32).toString('base64url');
  it('accepts the configured credential and rejects spoofed or missing values', () => {
    const auth = new LocalServiceAuth(credential, 'local');
    expect(() => auth.assertAuthorized(credential)).not.toThrow();
    for (const supplied of [undefined, '', 'wrong', [credential], { token: credential }]) {
      expect(() => auth.assertAuthorized(supplied)).toThrow('Service authentication failed.');
    }
  });
  it('accepts the same BFF credential boundary in the isolated sandbox mode', () => {
    const auth = new LocalServiceAuth(credential, 'sandbox');
    expect(() => auth.assertAuthorized(credential)).not.toThrow();
  });
  it('fails startup for missing/short credentials or deployed mode', () => {
    expect(() => new LocalServiceAuth(undefined, 'local')).toThrow();
    expect(() => new LocalServiceAuth('short', 'local')).toThrow();
    expect(() => new LocalServiceAuth('x'.repeat(1025), 'local')).toThrow();
    expect(() => new LocalServiceAuth(credential, 'production')).toThrow();
  });
});
