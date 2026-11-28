import { randomBytes, randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { bootstrapInternal } from './internal-main';
import { createDisposableTestDatabase } from '../../../packages/backend/test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../packages/backend/src/infrastructure/database/migration-runner';

describe('Internal listener production bootstrap', () => {
  it('binds loopback and registers service authentication without public routes', async () => {
    const fixture = await createDisposableTestDatabase();
    const identityEnvironment = {
      DATABASE_URL: (fixture.dataSource.options as { url: string }).url,
      IDENTITY_LOCAL_KEY: randomBytes(32).toString('base64'),
      COGNITO_ISSUER: 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture',
      COGNITO_CLIENT_ID: 'fixture', COGNITO_JWKS_URI: 'http://127.0.0.1:9999/jwks',
      COGNITO_TOKEN_ENDPOINT: 'http://127.0.0.1:9999/oauth2/token',
      COGNITO_REDIRECT_URI: 'http://localhost:3000/api/auth/callback',
    };
    const previousIdentity = Object.fromEntries(Object.keys(identityEnvironment).map(key => [key, process.env[key]]));
    Object.assign(process.env, identityEnvironment);
    const previous = { port: process.env.INTERNAL_API_PORT, mode: process.env.IDENTITY_MODE,
      credential: process.env.INTERNAL_SERVICE_CREDENTIAL };
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    process.env.INTERNAL_API_PORT = String(port);
    process.env.IDENTITY_MODE = 'local';
    process.env.INTERNAL_SERVICE_CREDENTIAL = randomBytes(32).toString('base64url');
    try {
      let startupError: unknown;
      const readinessLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        try {
          const unexpected = await bootstrapInternal();
          await unexpected.close();
        } catch (error) {
          startupError = error;
        }
        expect(readinessLog).toHaveBeenCalledWith(expect.stringContaining('"event":"database.readiness.failed"'));
        expect(JSON.parse(String(readinessLog.mock.calls.at(-1)?.[0]))).toMatchObject({
          level: 'error', event: 'database.readiness.failed', dependency: 'postgresql',
          reason: 'migration_history_missing',
        });
      } finally {
        readinessLog.mockRestore();
      }
      expect(startupError).toBeInstanceOf(Error);
      expect((startupError as Error).message).toContain('Required database migrations are not applied.');
      const migrationTable: Array<{ table_name: string | null }> = await fixture.dataSource.query(
        "SELECT to_regclass('public.typeorm_migrations')::text AS table_name",
      );
      expect(migrationTable[0].table_name).toBeNull();

      await runMigrationsWithAdvisoryLock(fixture.dataSource);
      const app = await bootstrapInternal();
      try {
        expect(app.getHttpServer().address()).toMatchObject({ address: '127.0.0.1', port });
        expect((await fetch(`http://127.0.0.1:${port}/livez`)).status).toBe(404);
        const response = await fetch(`http://127.0.0.1:${port}/internal/identity/callback`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        });
        expect(response.status).toBe(401);
        expect(await response.json()).toMatchObject({ code: 'UNAUTHORIZED', requestId: expect.any(String) });
        expect(response.headers.get('cache-control')).toBe('no-store');

        const requestId = randomUUID();
        const logger = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        try {
          const correlated = await fetch(`http://127.0.0.1:${port}/internal/identity/callback`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'x-request-id': requestId }, body: '{}',
          });
          const body = await correlated.json() as { requestId: string };
          expect(correlated.headers.get('x-request-id')).toBe(requestId);
          expect(body.requestId).toBe(requestId);
          expect(logger).toHaveBeenCalledWith(expect.stringContaining('"event":"http.request.rejected"'));
          const record = JSON.parse(String(logger.mock.calls.at(-1)?.[0]));
          expect(record).toMatchObject({ event: 'http.request.rejected', requestId, status: 401 });
        } finally {
          logger.mockRestore();
        }
      } finally { await app.close(); }
    } finally {
      for (const [key, value] of Object.entries({ INTERNAL_API_PORT: previous.port,
        IDENTITY_MODE: previous.mode, INTERNAL_SERVICE_CREDENTIAL: previous.credential })) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      for (const [key, value] of Object.entries(previousIdentity)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await fixture.dispose();
    }
  });

  it('validates sandbox Cognito endpoints before initializing database providers', async () => {
    const values: NodeJS.ProcessEnv = {
      IDENTITY_MODE: 'sandbox', INTERNAL_API_PORT: '4001',
      INTERNAL_SERVICE_CREDENTIAL: 's'.repeat(43),
      AWS_REGION: 'ap-southeast-1',
      IDENTITY_AWS_PROFILE: 'auction-c2c-provider-verification',
      IDENTITY_AWS_MFA_SERIAL: 'arn:aws:iam::955075461109:mfa/s003-owner-console',
      IDENTITY_KMS_ROLE_ARN: 'arn:aws:iam::955075461109:role/auction/auction-c2c-sandbox-identity-provider-verification',
      IDENTITY_KMS_KEY_ID: 'arn:aws:kms:ap-southeast-1:955075461109:key/00000000-0000-0000-0000-000000000001',
      COGNITO_ISSUER: 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture',
      COGNITO_CLIENT_ID: 'fixtureclient',
      COGNITO_JWKS_URI: 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture/.well-known/jwks.json',
      COGNITO_TOKEN_ENDPOINT: 'https://attacker.example/oauth2/token',
      COGNITO_REDIRECT_URI: 'http://localhost:3000/api/auth/callback', WEB_ORIGIN: 'http://localhost:3000',
    };
    const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
    const previousDatabaseUrl = process.env.DATABASE_URL;
    Object.assign(process.env, values);
    delete process.env.DATABASE_URL;
    try {
      await expect(bootstrapInternal()).rejects.toThrow('Sandbox Cognito provider configuration is invalid.');
    } finally {
      if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabaseUrl;
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });

  it('rejects pending identity migrations before listening and closes the production database pool', async () => {
    const fixture = await createDisposableTestDatabase();
    try {
    const databaseUrl = (fixture.dataSource.options as { url: string }).url;
    await runMigrationsWithAdvisoryLock(fixture.dataSource);
    const migration = fixture.dataSource.migrations.at(-1);
    if (!migration) throw new Error('The production migration list must not be empty.');
    const missingMigrationName = migration.name ?? migration.constructor.name;
    const [removed]: [Array<{ name: string }>, number] = await fixture.dataSource.query(
      'DELETE FROM public.typeorm_migrations WHERE name = $1 RETURNING name', [missingMigrationName],
    );
    expect(removed).toEqual([{ name: missingMigrationName }]);

    const environment = {
      DATABASE_URL: databaseUrl,
      IDENTITY_MODE: 'local',
      IDENTITY_LOCAL_KEY: randomBytes(32).toString('base64'),
      INTERNAL_SERVICE_CREDENTIAL: randomBytes(32).toString('base64url'),
      COGNITO_ISSUER: 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture',
      COGNITO_CLIENT_ID: 'fixture',
      COGNITO_JWKS_URI: 'http://127.0.0.1:9999/jwks',
      COGNITO_TOKEN_ENDPOINT: 'http://127.0.0.1:9999/oauth2/token',
      COGNITO_REDIRECT_URI: 'http://localhost:3000/api/auth/callback',
    };
    const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
    const previousPort = process.env.INTERNAL_API_PORT;
    const probe = createServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    Object.assign(process.env, environment, { INTERNAL_API_PORT: String(port), IDENTITY_MODE: 'local' });
    try {
      const [{ count: connectionsBefore }] = await fixture.dataSource.query(`
        SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = 'auction-backend'`);
      const readinessLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        await expect(bootstrapInternal()).rejects.toThrow('Required database migrations are not applied.');
        const record = readinessLog.mock.calls
          .map(([message]) => JSON.parse(String(message)) as Record<string, unknown>)
          .find(value => value.event === 'database.readiness.failed');
        expect(record).toMatchObject({ level: 'error', dependency: 'postgresql', reason: 'pending_migrations' });
        expect(record?.pendingMigrationCount).toBeGreaterThan(0);
      } finally {
        readinessLog.mockRestore();
      }

      const [{ count: connectionsAfter }] = await fixture.dataSource.query(`
        SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = 'auction-backend'`);
      expect(connectionsAfter).toBe(connectionsBefore);
      const stillPending: Array<{ name: string }> = await fixture.dataSource.query(
        'SELECT name FROM public.typeorm_migrations WHERE name = $1', [missingMigrationName],
      );
      expect(stillPending).toEqual([]);
    } finally {
      if (previousPort === undefined) delete process.env.INTERNAL_API_PORT;
      else process.env.INTERNAL_API_PORT = previousPort;
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
    } finally {
      await fixture.dispose();
    }
  });
});
