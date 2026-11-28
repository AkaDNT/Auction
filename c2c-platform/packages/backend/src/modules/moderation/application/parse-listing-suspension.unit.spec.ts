import { parseListingSuspension } from './parse-listing-suspension';

describe('parseListingSuspension', () => {
  it('trims and accepts a reason at the approved minimum boundary', () => {
    expect(parseListingSuspension({ testData: true, reason: '  0123456789  ' })).toEqual({
      testData: true,
      reason: '0123456789',
    });
  });

  it('counts Unicode code points and accepts the maximum boundary', () => {
    expect(parseListingSuspension({ testData: true, reason: '😀'.repeat(1_000) }).reason)
      .toHaveLength(2_000);
  });

  it.each([
    undefined,
    null,
    [],
    {},
    { testData: false, reason: 'long enough reason' },
    { testData: true, reason: 'short' },
    { testData: true, reason: '          ' },
    { testData: true, reason: '😀'.repeat(1_001) },
    { testData: true, reason: 'long enough reason', unexpected: true },
  ])('rejects invalid input %#', value => {
    expect(() => parseListingSuspension(value)).toThrow();
  });
});
