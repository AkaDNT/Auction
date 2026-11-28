import { createPostgresDataSource } from './database.config';
import { runMigrationsWithAdvisoryLock } from './migration-runner';

export async function runPendingDatabaseMigrations(): Promise<void> {
  const dataSource = createPostgresDataSource();
  try {
    await dataSource.initialize();
    await runMigrationsWithAdvisoryLock(dataSource);
  } finally {
    if (dataSource.isInitialized) await dataSource.destroy();
  }
}

if (require.main === module) {
  void runPendingDatabaseMigrations().catch((error: unknown) => {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code)
        : undefined;
    console.error(
      code
        ? `Database migrations failed (database error ${code}); connection details are redacted.`
        : 'Database migrations failed; connection details are redacted.',
    );
    process.exitCode = 1;
  });
}
