import { sessionCookiePolicy } from './session-cookie-policy';

describe('Session cookie security policy', () => {
  const expiry = new Date('2027-01-01T00:00:00Z');
  it('uses host-scoped secure production settings without Domain', () => {
    expect(sessionCookiePolicy('production', expiry)).toEqual({
      name: '__Host-auction-session', httpOnly: true, secure: true,
      sameSite: 'lax', path: '/', expires: expiry,
    });
  });
  it('separates local HTTP cookies from production', () => {
    expect(sessionCookiePolicy('local', expiry)).toEqual({
      name: 'auction-session-local', httpOnly: true, secure: false,
      sameSite: 'lax', path: '/', expires: expiry,
    });
  });
  it('rejects invalid expiry or unknown mode', () => {
    expect(() => sessionCookiePolicy('production', new Date('invalid'))).toThrow();
    expect(() => sessionCookiePolicy('staging' as 'production', expiry)).toThrow();
  });
});
