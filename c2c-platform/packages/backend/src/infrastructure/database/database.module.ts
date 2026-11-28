import {
  Injectable,
  Logger,
  Module,
  type OnApplicationShutdown,
  ServiceUnavailableException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';

import { createPostgresDataSource } from './database.config';
import { TypeOrmUnitOfWork } from './unit-of-work';

@Injectable()
export class DatabaseReadinessService {
  private readonly logger = new Logger(DatabaseReadinessService.name);

  constructor(private readonly dataSource: DataSource) {}

  async assertReady(): Promise<void> {
    await this.assertDatabaseConnection();
  }

  async assertIdentitySchemaReady(): Promise<void> {
    await this.assertDatabaseConnection();

    try {
      const [{ table_name: migrationTable }]: Array<{ table_name: string | null }> = await this.dataSource.query(
        "SELECT to_regclass('public.typeorm_migrations')::text AS table_name",
      );
      if (migrationTable === null) {
        this.logger.error(JSON.stringify({ level: 'error', event: 'database.readiness.failed',
          dependency: 'postgresql', reason: 'migration_history_missing' }));
        throw new ServiceUnavailableException('Required database migrations are not applied.');
      }

      const appliedRows: Array<{ name: string }> = await this.dataSource.query(
        'SELECT name FROM public.typeorm_migrations',
      );
      const expectedMigrations = this.dataSource.migrations.map(
        (migration) => migration.name ?? migration.constructor.name,
      );
      const applied = new Set(appliedRows.map(({ name }) => name));
      const pending = expectedMigrations.filter((name) => !applied.has(name));
      if (pending.length > 0) {
        this.logger.error(JSON.stringify({ level: 'error', event: 'database.readiness.failed',
          dependency: 'postgresql', reason: 'pending_migrations', pendingMigrationCount: pending.length,
          firstPendingMigration: pending[0] }));
        throw new ServiceUnavailableException('Required database migrations are not applied.');
      }
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      this.logger.error(JSON.stringify({ level: 'error', event: 'database.readiness.failed',
        dependency: 'postgresql', reason: 'schema_check_failed' }));
      throw new ServiceUnavailableException('Required database schema could not be verified.');
    }
  }

  private async assertDatabaseConnection(): Promise<void> {
    if (!this.dataSource.isInitialized) {
      this.logger.error(JSON.stringify({ level: 'error', event: 'database.readiness.failed',
        dependency: 'postgresql', reason: 'data_source_uninitialized' }));
      throw new ServiceUnavailableException({ status: 'unavailable' });
    }
    try {
      await this.dataSource.query('SELECT 1');
    } catch {
      this.logger.error(JSON.stringify({ level: 'error', event: 'database.readiness.failed',
        dependency: 'postgresql', reason: 'connection_check_failed' }));
      throw new ServiceUnavailableException({ status: 'unavailable' });
    }
  }
}

@Injectable()
class DatabaseLifecycle implements OnApplicationShutdown {
  constructor(private readonly dataSource: DataSource) {}

  async onApplicationShutdown(): Promise<void> {
    if (this.dataSource.isInitialized) await this.dataSource.destroy();
  }
}

@Module({
  providers: [
    {
      provide: DataSource,
      useFactory: async (): Promise<DataSource> => {
        const dataSource = createPostgresDataSource();
        await dataSource.initialize();
        return dataSource;
      },
    },
    {
      provide: TypeOrmUnitOfWork,
      inject: [DataSource],
      useFactory: (dataSource: DataSource) => new TypeOrmUnitOfWork(dataSource),
    },
    DatabaseReadinessService,
    DatabaseLifecycle,
  ],
  exports: [DataSource, TypeOrmUnitOfWork, DatabaseReadinessService],
})
export class DatabaseModule {}
