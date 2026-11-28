import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  DatabaseReadinessService,
  readListingMediaProcessingWorkerOptions,
  type ListingMediaProcessingWorkerOptions,
} from '@repo/backend';
import type { INestApplicationContext } from '@nestjs/common';

import { AppModule } from './app.module';

export async function bootstrapWorker(
  options: ListingMediaProcessingWorkerOptions = readListingMediaProcessingWorkerOptions(),
): Promise<INestApplicationContext> {
  const app = await NestFactory.createApplicationContext(AppModule.register(options));
  app.enableShutdownHooks();
  try {
    await app.get(DatabaseReadinessService).assertReady();
    new Logger('WorkerBootstrap').log(
      options.enabled
        ? 'Database preflight passed; listing media processing is enabled.'
        : 'Database preflight passed; listing media processing is disabled.',
    );
    if (!options.enabled) await app.close();
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}

if (require.main === module) {
  void bootstrapWorker().catch(error => {
    const errorType = error instanceof Error ? error.name : 'UnknownError';
    new Logger('WorkerBootstrap').error(JSON.stringify({
      level: 'error', event: 'worker.startup.failed', errorType,
    }));
    process.exitCode = 1;
  });
}
