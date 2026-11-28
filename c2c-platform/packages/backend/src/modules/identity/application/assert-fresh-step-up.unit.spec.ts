import { assertFreshStepUp } from './assert-fresh-step-up';

describe('Step-up freshness against an authoritative transaction timestamp', () => {
  const authenticationTime = 1800000000;
  it('accepts evidence at authentication time and exactly five minutes later', () => {
    expect(() => assertFreshStepUp(authenticationTime, new Date(authenticationTime * 1000))).not.toThrow();
    expect(() => assertFreshStepUp(authenticationTime, new Date(authenticationTime * 1000 + 300000))).not.toThrow();
  });
  it.each([300001, -1])('rejects an age of %sms', age => {
    expect(() => assertFreshStepUp(authenticationTime, new Date(authenticationTime * 1000 + age)))
      .toThrow(expect.objectContaining({ code: 'INVALID_IDENTITY_TOKEN' }));
  });
  it.each([NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER])('rejects invalid authentication timestamps %s', value => {
    expect(() => assertFreshStepUp(value, new Date(authenticationTime * 1000))).toThrow();
  });
  it('rejects an invalid authoritative timestamp', () => {
    expect(() => assertFreshStepUp(authenticationTime, new Date(NaN))).toThrow();
  });
});
