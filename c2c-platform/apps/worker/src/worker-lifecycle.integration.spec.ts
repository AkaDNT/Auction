import { NestFactory } from '@nestjs/core';
import { DataSource, type DataSourceOptions } from 'typeorm';

import { createDisposableTestDatabase } from '../../../packages/backend/test/database-test-harness';

import { AppModule } from './app.module';

describe('worker application lifecycle', () => {
  it('boots and closes the production application context without an HTTP listener', async () => {
    const previousDatabaseUrl = process.env.DATABASE_URL;
    const database = await createDisposableTestDatabase();
    process.env.DATABASE_URL = String((database.dataSource.options as Extract<DataSourceOptions, { type: 'postgres' }>).url);
    await database.dataSource.destroy();
    try {
      const app = await NestFactory.createApplicationContext(AppModule.register({ enabled: false }), { logger: false });
      const dataSource = app.get(DataSource);
      expect(dataSource.isInitialized).toBe(true);

      await expect(app.close()).resolves.toBeUndefined();
      expect(dataSource.isInitialized).toBe(false);
    } finally {
      if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabaseUrl;
      await database.dispose();
    }
  });
});
