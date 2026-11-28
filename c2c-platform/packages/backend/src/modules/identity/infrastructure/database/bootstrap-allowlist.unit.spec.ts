import { assertBootstrapAllowlist } from './bootstrap-allowlist';

describe('Bootstrap operator allowlist', () => {
  const request = {
    operationId: 'operation', userId: 'target', provider: 'issuer', subject: 'subject',
    operatorReference: 'operator', reason: 'initial admin', confirmation: 'confirmation',
  };
  it('accepts only the exact independently configured identity tuple', () => {
    expect(() => assertBootstrapAllowlist(request, JSON.stringify({
      userId: 'target', provider: 'issuer', subject: 'subject',
    }))).not.toThrow();
  });
  it.each([undefined, '', '{}', 'null', '[]', '{invalid',
    JSON.stringify({ userId: 'other', provider: 'issuer', subject: 'subject' }),
    JSON.stringify({ userId: 'target', provider: 'issuer', subject: 'other' }),
    JSON.stringify({ userId: 'target', provider: 'other', subject: 'subject' }),
  ])('fails closed for missing, malformed or mismatched configuration', (value) => {
    expect(() => assertBootstrapAllowlist(request, value))
      .toThrow('Bootstrap identity is not allowlisted.');
  });
});
