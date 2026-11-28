import { parseProviderTokenBundle } from './provider-token-bundle';

describe('Encrypted provider token bundle contract', () => {
  const valid = { schemaVersion: 1, provider: 'fixture-provider', subject: 'fixture-subject',
    accessToken: 'fixture-access', idToken: 'fixture-id', refreshToken: 'fixture-refresh' };
  it('parses the versioned bundle without exposing extra data', () => {
    expect(parseProviderTokenBundle(Buffer.from(JSON.stringify({ ...valid, roles: ['ADMIN'] })))).toEqual(valid);
  });
  it.each([null, [], {}, { ...valid, schemaVersion: 2 }, { ...valid, refreshToken: '' },
    { ...valid, subject: 12 }, { ...valid, accessToken: undefined }])('rejects invalid bundle metadata', (payload) => {
    expect(() => parseProviderTokenBundle(Buffer.from(JSON.stringify(payload))))
      .toThrow('Provider token bundle is invalid.');
  });
  it('sanitizes malformed JSON errors', () => {
    expect(() => parseProviderTokenBundle(Buffer.from('sensitive-invalid-json')))
      .toThrow('Provider token bundle is invalid.');
  });
  it('retains an optional verified administration target while accepting legacy bundles without it', () => {
    const withTarget = { ...valid, providerUsername: 'Google_fixture-user' };
    expect(parseProviderTokenBundle(Buffer.from(JSON.stringify(withTarget)))).toEqual(withTarget);
    expect(parseProviderTokenBundle(Buffer.from(JSON.stringify(valid))).providerUsername).toBeUndefined();
  });
});
