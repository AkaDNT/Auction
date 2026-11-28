import { internalListenerConfig } from './internal-listener.config';

describe('Local internal listener configuration', () => {
  it('uses a distinct loopback-only listener', () => {
    expect(internalListenerConfig({ IDENTITY_MODE: 'local' })).toEqual({ host: '127.0.0.1', port: 4001 });
  });
  it('allows the Cognito-backed sandbox only on the same loopback-only listener', () => {
    expect(internalListenerConfig({ IDENTITY_MODE: 'sandbox' })).toEqual({ host: '127.0.0.1', port: 4001 });
  });
  it.each(['', '0', '4000', '65536', 'abc', '1.5'])('rejects invalid or conflicting port %s', (port) => {
    expect(() => internalListenerConfig({ IDENTITY_MODE: 'local', INTERNAL_API_PORT: port }))
      .toThrow('Internal listener configuration is invalid.');
  });
  it('refuses deployment before service authentication and networking verification', () => {
    expect(() => internalListenerConfig({ IDENTITY_MODE: 'production' })).toThrow();
    expect(() => internalListenerConfig({ IDENTITY_MODE: 'staging' })).toThrow();
    expect(() => internalListenerConfig({})).toThrow();
  });
});
