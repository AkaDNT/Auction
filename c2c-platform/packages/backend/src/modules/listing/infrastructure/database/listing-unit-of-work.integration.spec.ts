import { randomUUID } from 'node:crypto';
import type { DataSource, QueryRunner } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import type { ListingTransaction } from '../../application/listing-transaction';
import { createListingUnitOfWork } from '../../../../infrastructure/database/create-listing-unit-of-work';

describe('PostgresListingUnitOfWork eligibility contract', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  let unitOfWork: ReturnType<typeof createListingUnitOfWork>;

  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
    unitOfWork = createListingUnitOfWork(new TypeOrmUnitOfWork(db));
  });

  afterAll(async () => { if (dispose) await dispose(); });

  async function fixture(options: {
    profileStatus?: string;
    accountStatus?: string;
    emailVerified?: boolean;
    approved?: boolean;
  } = {}) {
    const userId = randomUUID();
    const reviewerId = randomUUID();
    const sellerId = randomUUID();
    await new TypeOrmUnitOfWork(db).execute(async manager => {
      await manager.query(`INSERT INTO identity.users (id, email_verified, account_status)
        VALUES ($1, $2, $3), ($4, true, 'ACTIVE')`,
      [userId, options.emailVerified ?? true, options.accountStatus ?? 'ACTIVE', reviewerId]);
      await manager.query(`INSERT INTO seller.seller_profiles
        (id, user_id, current_profile_version, status) VALUES ($1, $2, 1, $3)`,
      [sellerId, userId, options.profileStatus ?? 'APPROVED']);
      await manager.query(`INSERT INTO seller.seller_profile_versions
        (seller_id, version, fake_display_name, fake_description)
        VALUES ($1, 1, 'Fake seller', 'Test fixture only')`, [sellerId]);
      if (options.approved ?? true) {
        await manager.query(`INSERT INTO seller.seller_verifications
          (id, seller_id, profile_version, subject_user_id, reviewer_id, decision, reason)
          VALUES ($1, $2, 1, $3, $4, 'APPROVED', 'Fixture approval')`,
        [randomUUID(), sellerId, userId, reviewerId]);
      }
    });
    return { userId, sellerId };
  }

  it('checks current account and approved seller profile through the transaction callback', async () => {
    const { userId } = await fixture();
    await expect(unitOfWork.execute(transaction => transaction.isSellerEligible(userId))).resolves.toBe(true);
  });

  it('does not allow a retained transaction capability to run after commit', async () => {
    const { userId } = await fixture();
    let retainedTransaction: ListingTransaction | undefined;
    await unitOfWork.execute(async transaction => {
      retainedTransaction = transaction;
      return undefined;
    });
    await expect(retainedTransaction?.isSellerEligible(userId)).rejects.toThrow('active Listing transaction');
  });

  it.each(['DRAFT', 'PENDING_REVIEW', 'REJECTED', 'SUSPENDED'])(
    'rejects seller profile state %s', async profileStatus => {
      const { userId } = await fixture({ profileStatus });
      await expect(unitOfWork.execute(transaction => transaction.isSellerEligible(userId))).resolves.toBe(false);
    },
  );

  it('rejects inactive or unverified accounts, missing seller profiles, and missing approval evidence', async () => {
    const inactive = await fixture({ accountStatus: 'SUSPENDED' });
    const unverified = await fixture({ emailVerified: false });
    const unapproved = await fixture({ approved: false });
    await expect(unitOfWork.execute(transaction => transaction.isSellerEligible(inactive.userId))).resolves.toBe(false);
    await expect(unitOfWork.execute(transaction => transaction.isSellerEligible(unverified.userId))).resolves.toBe(false);
    await expect(unitOfWork.execute(transaction => transaction.isSellerEligible(unapproved.userId))).resolves.toBe(false);
    await expect(unitOfWork.execute(transaction => transaction.isSellerEligible(randomUUID()))).resolves.toBe(false);
  });

  it('does not reuse approval from an older seller profile version', async () => {
    const { userId, sellerId } = await fixture();
    await new TypeOrmUnitOfWork(db).execute(async manager => {
      await manager.query(`INSERT INTO seller.seller_profile_versions
        (seller_id, version, fake_display_name, fake_description)
        VALUES ($1, 2, 'Changed fake seller', 'Changed fixture only')`, [sellerId]);
      await manager.query('UPDATE seller.seller_profiles SET current_profile_version = 2 WHERE id = $1', [sellerId]);
    });
    await expect(unitOfWork.execute(transaction => transaction.isSellerEligible(userId))).resolves.toBe(false);
  });

  it('holds eligibility row locks until the callback transaction commits', async () => {
    const { userId, sellerId } = await fixture();
    await unitOfWork.execute(async transaction => {
      expect(await transaction.isSellerEligible(userId)).toBe(true);
      await expect(db.query('SELECT id FROM identity.users WHERE id = $1 FOR NO KEY UPDATE NOWAIT', [userId]))
        .rejects.toMatchObject({ code: '55P03' });
      await expect(db.query('SELECT id FROM seller.seller_profiles WHERE id = $1 FOR NO KEY UPDATE NOWAIT', [sellerId]))
        .rejects.toMatchObject({ code: '55P03' });
    });
    await expect(db.query('SELECT id FROM seller.seller_profiles WHERE id = $1 FOR NO KEY UPDATE NOWAIT', [sellerId]))
      .resolves.toHaveLength(1);
  });

  it('rechecks eligibility after waiting for an earlier status writer to commit', async () => {
    const { userId } = await fixture();
    const writer: QueryRunner = db.createQueryRunner();
    await writer.connect();
    await writer.startTransaction('READ COMMITTED');
    try {
      const [{ pid: writerPid }]: Array<{ pid: number }> = await writer.query('SELECT pg_backend_pid() AS pid');
      await writer.query("UPDATE identity.users SET account_status = 'SUSPENDED' WHERE id = $1", [userId]);

      const eligibilityPromise = unitOfWork.execute(transaction => transaction.isSellerEligible(userId));
      await waitUntilBlockedBy(writerPid, 'identity.users');
      await writer.commitTransaction();

      await expect(eligibilityPromise).resolves.toBe(false);
    } finally {
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      await writer.release();
    }
  });

  it('rejects eligibility after waiting for a seller suspension writer to commit', async () => {
    const { userId, sellerId } = await fixture();
    const writer: QueryRunner = db.createQueryRunner();
    await writer.connect();
    await writer.startTransaction('READ COMMITTED');
    try {
      const [{ pid: writerPid }]: Array<{ pid: number }> = await writer.query('SELECT pg_backend_pid() AS pid');
      await writer.query("UPDATE seller.seller_profiles SET status = 'SUSPENDED' WHERE id = $1", [sellerId]);

      const eligibilityPromise = unitOfWork.execute(transaction => transaction.isSellerEligible(userId));
      await waitUntilBlockedBy(writerPid, 'seller.seller_profiles');
      await writer.commitTransaction();

      await expect(eligibilityPromise).resolves.toBe(false);
    } finally {
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      await writer.release();
    }
  });

  async function waitUntilBlockedBy(writerPid: number, tableName: string): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const rows: Array<{ pid: number }> = await db.query(`SELECT pid FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND $1 = ANY(pg_blocking_pids(pid))
          AND query LIKE $2`, [writerPid, `%${tableName}%`]);
      if (rows.length > 0) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Eligibility transaction was not observed waiting on the writer for ${tableName}.');
  }
});
