import type { DataSource } from 'typeorm';

import {
  createIsolatedTestDataSource,
  createTestSchema,
  dropTestSchema,
} from '../../../test/database-test-harness';
import { TypeOrmUnitOfWork } from './unit-of-work';

describe('TypeOrmUnitOfWork with the production DataSource factory', () => {
  let dataSource: DataSource;
  let schemaName: string;
  let unitOfWork: TypeOrmUnitOfWork;

  beforeAll(async () => {
    dataSource = await createIsolatedTestDataSource();
    schemaName = await createTestSchema(dataSource);
    await dataSource.query(
      `CREATE TABLE "${schemaName}".transaction_probe (id integer PRIMARY KEY)`,
    );
    unitOfWork = new TypeOrmUnitOfWork(dataSource);
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      if (schemaName) await dropTestSchema(dataSource, schemaName);
      await dataSource.destroy();
    }
  });

  it('rolls back earlier writes when a later operation fails', async () => {
    await expect(
      unitOfWork.execute(async (manager) => {
        await manager.query(`INSERT INTO "${schemaName}".transaction_probe (id) VALUES (1)`);
        throw new Error('intentional rollback probe');
      }),
    ).rejects.toThrow('intentional rollback probe');

    const rows: Array<{ count: string }> = await dataSource.query(
      `SELECT count(*)::text AS count FROM "${schemaName}".transaction_probe`,
    );
    expect(rows[0].count).toBe('0');
  });

  it('does not retry PostgreSQL serialization errors behind the caller', async () => {
    let callbackCount = 0;

    await expect(
      unitOfWork.execute(async (manager) => {
        callbackCount += 1;
        await manager.query(
          "DO $$ BEGIN RAISE EXCEPTION USING ERRCODE = '40001'; END $$",
        );
      }),
    ).rejects.toMatchObject({ code: '40001' });

    expect(callbackCount).toBe(1);
  });
});
