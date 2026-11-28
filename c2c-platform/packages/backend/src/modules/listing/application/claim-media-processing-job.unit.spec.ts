import { mediaProcessingRetryDelaySeconds } from './claim-media-processing-job';

describe('mediaProcessingRetryDelaySeconds', () => {
  it.each([[1, 5], [2, 30], [3, 120], [4, 600], [5, null], [0, null]])(
    'returns the bounded retry delay for attempt %s', (attempt, expected) => {
      expect(mediaProcessingRetryDelaySeconds(attempt)).toBe(expected);
    },
  );
});
