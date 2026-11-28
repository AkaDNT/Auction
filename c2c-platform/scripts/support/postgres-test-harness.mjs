import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const composeFile = 'infra/docker-compose-local.yml';
const service = 'postgres-test';

export async function withPostgresTestDatabase(run) {
  const existingContainer = compose(['ps', '--all', '--quiet', service], { capture: true }).stdout.trim();
  const runningContainer = compose(['ps', '--quiet', service], { capture: true }).stdout.trim();
  const wasRunning = Boolean(runningContainer);
  try {
    if (!wasRunning) compose(['--profile', 'test', 'up', '--detach', '--wait', service]);

    const baseUrl = postgresTestUrl();
    const databaseName = `auction_test_emulator_${randomBytes(8).toString('hex')}`;
    const databaseUrl = new URL(baseUrl);
    databaseUrl.pathname = `/${databaseName}`;
    const adminUrl = new URL(baseUrl);
    adminUrl.pathname = '/postgres';
    const { createPostgresDataSource } = await import(
      '../../packages/backend/dist/infrastructure/database/database.config.js'
    );
    const admin = createPostgresDataSource({ DATABASE_URL: adminUrl.toString(), DATABASE_POOL_MAX: '1' });
    let databaseCreated = false;

    try {
      await admin.initialize();
      await admin.query(`CREATE DATABASE "${databaseName}"`);
      databaseCreated = true;
      await run(databaseUrl.toString());
    } finally {
      if (admin.isInitialized) {
        try {
          if (databaseCreated) {
            await admin.query(
              'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
              [databaseName],
            );
            await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
          }
        } finally {
          await admin.destroy();
        }
      }
    }
  } finally {
    if (!wasRunning) {
      if (existingContainer) compose(['stop', service], { allowFailure: true });
      else compose(['rm', '--force', '--stop', service], { allowFailure: true });
    }
  }
}

function postgresTestUrl() {
  const username = process.env.POSTGRES_TEST_USER ?? 'auction_test';
  const password = process.env.POSTGRES_TEST_PASSWORD ?? 'auction-test-local-only';
  const database = process.env.POSTGRES_TEST_DB ?? 'auction_test_local';
  const port = Number(process.env.POSTGRES_TEST_PORT ?? 5433);
  if (!/^auction_test_[a-z0-9_]+$/i.test(database)) {
    throw new Error('POSTGRES_TEST_DB must start with auction_test_.');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('POSTGRES_TEST_PORT must be an integer between 1 and 65535.');
  }
  const url = new URL('postgres://127.0.0.1');
  url.username = username;
  url.password = password;
  url.port = String(port);
  url.pathname = `/${database}`;
  return url;
}

function compose(args, options = {}) {
  const result = spawnSync('docker', ['compose', '--file', composeFile, ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    windowsHide: true,
    stdio: options.capture ? 'pipe' : 'inherit',
  });
  if (result.error) throw result.error;
  if (!options.allowFailure && result.status !== 0) {
    const diagnostic = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
    throw new Error(
      `Docker Compose failed with exit code ${result.status}: ${args.slice(0, 2).join(' ')}` +
      (diagnostic ? `\n${diagnostic}` : ''),
    );
  }
  return result;
}
