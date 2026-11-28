import type { DataSource } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';

describe('Authorization migration using production DataSource', () => {
  let dataSource: DataSource;
  let dispose: () => Promise<void>;
  beforeAll(async () => {
    ({ dataSource, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(dataSource);
  });
  afterAll(async () => { await dispose(); });

  it('seeds explicit permissions without granting USER privileged capabilities', async () => {
    const rows = await dataSource.query(`
      SELECT role_code, permission_code FROM identity.role_permissions
      ORDER BY role_code, permission_code
    `);
    expect(rows).toEqual([
      { role_code: 'ADMIN', permission_code: 'identity.role.grant' },
      { role_code: 'ADMIN', permission_code: 'identity.role.revoke' },
      { role_code: 'ADMIN', permission_code: 'listing.review' },
      { role_code: 'ADMIN', permission_code: 'listing.suspend' },
      { role_code: 'ADMIN', permission_code: 'seller.review' },
      { role_code: 'MODERATOR', permission_code: 'listing.review' },
      { role_code: 'MODERATOR', permission_code: 'seller.review' },
    ]);
  });
});
