import { NestFactory } from '@nestjs/core';
import { DataSource, type DataSourceOptions } from 'typeorm';

import { createDisposableTestDatabase } from '../../../packages/backend/test/database-test-harness';
import { AppModule } from './app.module';
import { bootstrapWorker } from './main';

describe('worker production database composition', () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let dispose: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const database = await createDisposableTestDatabase();
    dispose = database.dispose;
    process.env.DATABASE_URL = String((database.dataSource.options as Extract<DataSourceOptions, { type: 'postgres' }>).url);
    await database.dataSource.destroy();
  });

  afterAll(async () => {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (dispose) await dispose();
  });

  it('initializes one production DataSource and destroys it when the context closes', async () => {
    const app = await NestFactory.createApplicationContext(AppModule.register({ enabled: false }), { logger: false });
    const dataSource = app.get(DataSource);
    expect(dataSource.isInitialized).toBe(true);

    await app.close();
    expect(dataSource.isInitialized).toBe(false);
  });

  it('runs the production disabled-mode preflight and closes the database cleanly', async () => {
    const app = await bootstrapWorker({ enabled: false });
    expect(app.get(DataSource).isInitialized).toBe(false);
  });
});
