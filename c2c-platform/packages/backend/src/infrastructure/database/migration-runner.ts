import type { DataSource } from 'typeorm';

const databaseMigrationLockId = '733418260193';

export async function runMigrationsWithAdvisoryLock(
  dataSource: DataSource,
 ) {
  const lockConnection = dataSource.createQueryRunner();
  let connectionEstablished = false;
  let lockAcquired = false;

  try {
    await lockConnection.connect();
    connectionEstablished = true;
    await lockConnection.query('SELECT pg_advisory_lock($1::bigint)', [databaseMigrationLockId]);
    lockAcquired = true;
    return await dataSource.runMigrations({ transaction: 'all' });
  } finally {
    try {
      if (connectionEstablished && lockAcquired) {
        await lockConnection.query('SELECT pg_advisory_unlock($1::bigint)', [
          databaseMigrationLockId,
        ]);
      }
    } finally {
      if (connectionEstablished) await lockConnection.release();
    }
  }
}
