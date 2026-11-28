import { parseSellerSubmission, parseSellerReview } from './parse-seller-commands';

describe('Prototype seller command validation', () => {
  const submission = { testData: true, fakeDisplayName: ' Fake seller ', fakeDescription: ' Fake shop description ', expectedVersion: null };
  const review = { testData: true, profileVersion: '1', decision: 'APPROVED', reason: ' Fixture review reason ' };
  it('trims approved text fields and preserves explicit initial-version intent', () => {
    expect(parseSellerSubmission(submission)).toEqual({ ...submission, fakeDisplayName: 'Fake seller', fakeDescription: 'Fake shop description' });
    expect(parseSellerReview(review)).toEqual({ ...review, reason: 'Fixture review reason' });
  });
  it('accepts the exact lower and upper character boundaries', () => {
    for (const [name, description] of [[3, 10], [80, 2000]]) {
      expect(parseSellerSubmission({ ...submission, fakeDisplayName: 'đ'.repeat(name), fakeDescription: 'a'.repeat(description) }).fakeDisplayName).toHaveLength(name);
    }
    for (const size of [10, 1000]) expect(parseSellerReview({ ...review, reason: 'a'.repeat(size) }).reason).toHaveLength(size);
  });
  it.each([
    { fakeDisplayName: 'ab' }, { fakeDisplayName: 'a'.repeat(81) }, { fakeDescription: 'short' },
    { fakeDescription: 'a'.repeat(2001) }, { testData: false }, { phone: 'not-allowed' },
    { userId: 'injected' }, { expectedVersion: 1 }, { expectedVersion: '01' },
    { expectedVersion: '9223372036854775807' },
  ])('rejects invalid submission %j', change => {
    expect(() => parseSellerSubmission({ ...submission, ...change })).toThrow(expect.objectContaining({ code: 'INVALID_SELLER_INPUT' }));
  });
  it.each([{ reason: 'short' }, { reason: 'a'.repeat(1001) }, { decision: 'PUBLISHED' },
    { testData: false }, { profileVersion: '0' }, { profileVersion: 1 }, { roles: ['ADMIN'] }])('rejects invalid review %j', change => {
    expect(() => parseSellerReview({ ...review, ...change })).toThrow(expect.objectContaining({ code: 'INVALID_SELLER_INPUT' }));
  });
  it('accepts a decimal-string version without coercing it through JavaScript number', () => {
    expect(parseSellerSubmission({ ...submission, expectedVersion: '9007199254740993' }).expectedVersion).toBe('9007199254740993');
  });
});
