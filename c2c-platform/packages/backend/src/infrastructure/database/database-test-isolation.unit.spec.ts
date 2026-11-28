import { readFileSync } from 'node:fs';
import path from 'node:path';

const composePath = path.resolve(__dirname, '../../../../../infra/docker-compose-local.yml');

describe('local PostgreSQL test service contract', () => {
  it('defines a test-only service isolated from the persistent development database', () => {
    const compose = readFileSync(composePath, 'utf8');
    const testService = compose.match(/^  postgres-test:\r?\n((?:^(?:    .*|\s*)\r?\n)*)/m)?.[1];

    expect(testService).toBeDefined();
    expect(testService).toMatch(/profiles:\s*(?:\[\s*test\s*\]|(?:\r?\n\s+- test))/);
    expect(testService).toMatch(/image:\s*postgres:16/);
    expect(testService).toMatch(/auction_test_/);
    expect(testService).toMatch(/127\.0\.0\.1:\$\{POSTGRES_TEST_PORT:-5433\}:5432/);
    expect(testService).toMatch(/tmpfs:/);
    expect(testService).not.toMatch(/auction_clean_pg/);
  });
});
