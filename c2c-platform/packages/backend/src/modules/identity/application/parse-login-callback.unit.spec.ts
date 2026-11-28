import { parseLoginCallback } from './parse-login-callback';

describe('Internal callback input contract', () => {
  const valid = { state: 's'.repeat(43), binding: 'b'.repeat(43), code: 'fixture-code' };
  it('maps only callback correlation inputs', () => {
    expect(parseLoginCallback(valid)).toEqual(valid);
  });
  it.each([null, [], {}, { ...valid, nonce: 'injected' }, { ...valid, attemptId: 'injected' },
    { ...valid, redirectUri: 'https://attacker.test' }, { ...valid, state: '' },
    { ...valid, binding: ['bad'] }, { ...valid, code: 'x'.repeat(8193) }])('rejects malformed or server-owned fields', (value) => {
    expect(() => parseLoginCallback(value)).toThrow('Login callback input is invalid.');
  });
});
