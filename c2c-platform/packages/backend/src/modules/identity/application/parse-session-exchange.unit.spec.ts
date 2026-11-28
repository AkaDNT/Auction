import { parseSessionExchange } from './parse-session-exchange';

describe('Internal session exchange input', () => {
  const valid = { idToken: 'fixture-id', accessToken: 'fixture-access',
    refreshToken: 'fixture-refresh', nonce: 'fixture-nonce' };
  it('maps the exact approved input shape', () => {
    expect(parseSessionExchange(valid)).toEqual(valid);
  });
  it.each([null, [], {}, { ...valid, nonce: '' }, { ...valid, idToken: 1 },
    { ...valid, role: 'ADMIN' }, { ...valid, refreshExpiresAt: '2099-01-01' },
    { ...valid, accessToken: 'x'.repeat(20000) }])('rejects malformed or unapproved fields', (input) => {
    expect(() => parseSessionExchange(input)).toThrow('Session exchange input is invalid.');
  });
});
