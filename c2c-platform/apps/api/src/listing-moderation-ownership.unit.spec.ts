import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('Listing moderation persistence ownership', () => {
  it.each(['review-decision', 'suspension'])('keeps listing writes out of the moderation %s store', store => {
    const source = readFileSync(resolve(__dirname,
      '../../../packages/backend/src/modules/moderation/infrastructure/database',
      `postgres-listing-${store}-store.ts`), 'utf8');
    expect(/\bUPDATE\s+listing\.listings\b/i.test(source)).toBe(false);
  });
});
