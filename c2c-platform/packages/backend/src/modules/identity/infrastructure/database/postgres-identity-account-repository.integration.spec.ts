import type { DataSource } from 'typeorm';

import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { ResolveIdentityAccount } from '../../application/use-cases/resolve-identity-account';
import { PostgresIdentityAccountRepository } from './postgres-identity-account-repository';

describe('PostgreSQL identity account resolution', () => {
  let dataSource: DataSource;
  let dispose: () => Promise<void>;
  let resolveAccount: ResolveIdentityAccount;

  beforeAll(async () => {
    ({ dataSource, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(dataSource);
    resolveAccount = new ResolveIdentityAccount(
      new PostgresIdentityAccountRepository(new TypeOrmUnitOfWork(dataSource)),
    );
  });

  afterAll(async () => {
    await dispose();
  });

  it('provisions one account for concurrent first login of the same provider subject', async () => {
    const results = await Promise.all(Array.from({ length: 12 }, () =>
      resolveAccount.execute({
        provider: 'fixture-cognito',
        subject: 'same-subject',
        emailVerified: true,
      }),
    ));

    expect(new Set(results.map((result) => result.userId)).size).toBe(1);
    expect(results).toEqual(results.map((result) => ({
      ...result,
      accountStatus: 'ACTIVE',
      emailVerified: true,
      roles: ['USER'],
    })));

    const [counts] = await dataSource.query(`
      SELECT
        (SELECT count(*)::int FROM identity.users) AS users,
        (SELECT count(*)::int FROM identity.user_identities) AS identities,
        (SELECT count(*)::int FROM identity.role_grants) AS grants
    `) as [{ users: number; identities: number; grants: number }];
    expect(counts).toEqual({ users: 1, identities: 1, grants: 1 });
  });

  it('does not merge different provider subjects', async () => {
    const [first, second] = await Promise.all([
      resolveAccount.execute({
        provider: 'fixture-cognito', subject: 'subject-a', emailVerified: true,
      }),
      resolveAccount.execute({
        provider: 'fixture-cognito', subject: 'subject-b', emailVerified: true,
      }),
    ]);

    expect(first.userId).not.toBe(second.userId);
  });

  it('blocks a suspended account from resolving to an authenticated identity', async () => {
    const externalIdentity = {
      provider: 'fixture-cognito',
      subject: 'suspended-subject',
      emailVerified: true,
    };
    const account = await resolveAccount.execute(externalIdentity);
    await dataSource.query(
      `UPDATE identity.users
       SET account_status = 'SUSPENDED', suspension_epoch = suspension_epoch + 1
       WHERE id = $1`,
      [account.userId],
    );

    await expect(resolveAccount.execute(externalIdentity)).rejects.toMatchObject({
      code: 'IDENTITY_ACCOUNT_NOT_ACTIVE',
      message: 'Identity account is not active.',
    });
  });
});
