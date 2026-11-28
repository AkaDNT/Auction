import { localIdentityConfig } from '../../web/server/auth/local-identity-config';

describe('Local-hosted identity runtime configuration', () => {
  const base = {
    WEB_ORIGIN: 'http://localhost:3000',
    INTERNAL_IDENTITY_BASE_URL: 'http://127.0.0.1:4001',
    INTERNAL_SERVICE_CREDENTIAL: 'a'.repeat(43),
  };

  it('accepts sandbox mode while keeping the BFF and internal API on loopback', () => {
    expect(localIdentityConfig({ ...base, IDENTITY_MODE: 'sandbox' })).toMatchObject({
      mode: 'sandbox',
      origin: new URL(base.WEB_ORIGIN),
      internal: new URL(base.INTERNAL_IDENTITY_BASE_URL),
      credential: base.INTERNAL_SERVICE_CREDENTIAL,
    });
  });

  it('rejects public origins and non-loopback internal API hosts in sandbox mode', () => {
    expect(() => localIdentityConfig({ ...base, IDENTITY_MODE: 'sandbox', WEB_ORIGIN: 'https://example.test' })).toThrow();
    expect(() => localIdentityConfig({ ...base, IDENTITY_MODE: 'sandbox',
      INTERNAL_IDENTITY_BASE_URL: 'http://10.0.0.2:4001' })).toThrow();
  });

  it('continues to fail closed outside local and sandbox modes', () => {
    expect(() => localIdentityConfig({ ...base, IDENTITY_MODE: 'production' })).toThrow();
  });
});
