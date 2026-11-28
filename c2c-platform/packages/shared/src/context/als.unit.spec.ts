import { getTraceId, runWithTraceId } from './als';

describe('request trace context', () => {
  it('returns unknown when no request context is active', () => {
    expect(getTraceId()).toBe('unknown');
  });

  it('keeps concurrent asynchronous requests isolated', async () => {
    const readAfterDelay = (traceId: string, delayMs: number) =>
      runWithTraceId(traceId, async () => {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return getTraceId();
      });

    await expect(
      Promise.all([readAfterDelay('request-a', 10), readAfterDelay('request-b', 1)]),
    ).resolves.toEqual(['request-a', 'request-b']);
    expect(getTraceId()).toBe('unknown');
  });
});
