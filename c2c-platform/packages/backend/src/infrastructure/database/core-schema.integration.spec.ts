import { randomUUID } from 'node:crypto';

import type { DataSource, QueryRunner } from 'typeorm';

import { createDisposableTestDatabase } from '../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from './migration-runner';
import { TypeOrmUnitOfWork } from './unit-of-work';

describe('core PostgreSQL schema migrations', () => {
  let dataSource: DataSource;
  let dispose: () => Promise<void>;

  it('uses a fresh database for each core schema suite', async () => {
    const rows = await dataSource.query('SELECT current_database() AS name');
    expect(rows[0].name).toMatch(/^auction_test_[a-f0-9]{32}$/);
  });

  it('installs the approved prototype listing catalog from production migrations', async () => {
    await runMigrationsWithAdvisoryLock(dataSource);
    expect(await dataSource.query(
      'SELECT code, label, enabled FROM listing.categories ORDER BY code',
    )).toEqual([
      { code: 'books', label: 'Sách', enabled: true },
      { code: 'collectibles', label: 'Đồ sưu tầm thông thường', enabled: true },
      { code: 'electronics', label: 'Điện tử', enabled: true },
      { code: 'fashion', label: 'Thời trang', enabled: true },
      { code: 'home-goods', label: 'Đồ gia dụng', enabled: true },
    ]);
    expect(await dataSource.query(
      'SELECT code, label, enabled FROM listing.conditions ORDER BY code',
    )).toEqual([
      { code: 'new', label: 'Mới', enabled: true },
      { code: 'used-fair', label: 'Đã qua sử dụng, có dấu hiệu hao mòn rõ', enabled: true },
      { code: 'used-good', label: 'Đã qua sử dụng, hoạt động tốt', enabled: true },
    ]);
  });

  async function expectSqlState(operation: Promise<unknown>, code: string): Promise<void> {
    await expect(operation).rejects.toMatchObject({ code });
  }

  async function insertUser(queryRunner: QueryRunner, userId = randomUUID()): Promise<string> {
    await queryRunner.query(`INSERT INTO identity.users (id) VALUES ($1)`, [userId]);
    return userId;
  }

  async function createSellerProfile(
    queryRunner: QueryRunner,
    userId: string,
  ): Promise<string> {
    const sellerId = randomUUID();
    await queryRunner.startTransaction();
    try {
      await queryRunner.query(
        `INSERT INTO seller.seller_profiles (id, user_id, current_profile_version)
         VALUES ($1, $2, 1)`,
        [sellerId, userId],
      );
      await queryRunner.query(
        `INSERT INTO seller.seller_profile_versions
           (seller_id, version, fake_display_name, fake_description)
         VALUES ($1, 1, 'Fixture seller', 'Fixture description')`,
        [sellerId],
      );
      await queryRunner.commitTransaction();
      return sellerId;
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    }
  }

  async function createListing(
    queryRunner: QueryRunner,
    sellerId: string,
    sellerUserId: string,
  ): Promise<string> {
    await queryRunner.query(
      `INSERT INTO listing.categories (code, label) VALUES ('fixture-category', 'Fixture')
       ON CONFLICT (code) DO NOTHING`,
    );
    await queryRunner.query(
      `INSERT INTO listing.conditions (code, label) VALUES ('fixture-condition', 'Fixture')
       ON CONFLICT (code) DO NOTHING`,
    );
    const listingId = randomUUID();
    await queryRunner.startTransaction();
    try {
      await queryRunner.query(
        `INSERT INTO listing.listings
           (id, seller_id, seller_user_id, current_version, status)
         VALUES ($1, $2, $3, 1, 'APPROVED')`,
        [listingId, sellerId, sellerUserId],
      );
      await queryRunner.query(
        `INSERT INTO listing.listing_versions
           (listing_id, version, title, description, category_code, condition_code)
         VALUES ($1, 1, 'Fixture listing', 'Fixture description',
                 'fixture-category', 'fixture-condition')`,
        [listingId],
      );
      await queryRunner.commitTransaction();
      return listingId;
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    }
  }

  async function createAuction(
    queryRunner: QueryRunner,
    listingId: string,
    sellerUserId: string,
    status = 'SCHEDULED',
  ): Promise<string> {
    const auctionId = randomUUID();
    await queryRunner.query(
      `INSERT INTO auction.auctions
         (id, listing_id, listing_version, seller_user_id,
          starts_at, initial_ends_at, ends_at, status,
          starting_price, increment, current_price,
          seller_account_epoch, seller_profile_epoch)
       VALUES ($1, $2, 1, $3,
               '2026-11-13T02:00:00Z', '2026-11-13T03:00:00Z', '2026-11-13T03:00:00Z', $4,
               1000, 1000, 1000, 0, 0)`,
      [auctionId, listingId, sellerUserId, status],
    );
    return auctionId;
  }

  async function createBillingFixture(queryRunner: QueryRunner): Promise<{
    auctionId: string;
    entitlementId: string;
    listingId: string;
    orderId: string;
    sellerId: string;
    sellerUserId: string;
  }> {
    const sellerUserId = await insertUser(queryRunner);
    const sellerId = await createSellerProfile(queryRunner, sellerUserId);
    const listingId = await createListing(queryRunner, sellerId, sellerUserId);
    const auctionId = await createAuction(queryRunner, listingId, sellerUserId);
    await queryRunner.query(
      `INSERT INTO billing.service_products (code, label)
       VALUES ('LISTING_PUBLICATION', 'Fixture publication')
       ON CONFLICT (code) DO NOTHING`,
    );
    await queryRunner.query(
      `INSERT INTO billing.service_price_versions
         (product_code, version, amount_vnd, effective_at)
       VALUES ('LISTING_PUBLICATION', 1, 10000, '2026-11-12T00:00:00Z')
       ON CONFLICT (product_code, version) DO NOTHING`,
    );
    const orderId = randomUUID();
    await queryRunner.query(
      `INSERT INTO billing.service_orders
         (id, seller_id, listing_id, auction_id, amount_snapshot, created_at, expires_at)
       VALUES ($1, $2, $3, $4, 10000, $5, $6)`,
      [
        orderId,
        sellerId,
        listingId,
        auctionId,
        '2026-11-12T02:00:00Z',
        '2026-11-12T02:30:00Z',
      ],
    );
    await queryRunner.query(
      `INSERT INTO billing.service_order_items
         (order_id, line_no, product_code, price_version, unit_amount)
       VALUES ($1, 1, 'LISTING_PUBLICATION', 1, 10000)`,
      [orderId],
    );
    const entitlementId = randomUUID();
    await queryRunner.query(
      `INSERT INTO entitlement.entitlements
         (id, order_id, seller_id, listing_id, auction_id, granted_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        entitlementId,
        orderId,
        sellerId,
        listingId,
        auctionId,
        '2026-11-12T03:00:00Z',
        '2026-12-12T03:00:00Z',
      ],
    );
    return { auctionId, entitlementId, listingId, orderId, sellerId, sellerUserId };
  }

  beforeAll(async () => {
    ({ dataSource, dispose } = await createDisposableTestDatabase());
  });

  afterAll(async () => {
    if (dispose) await dispose();
  });

  it('creates the first reviewed identity and seller tables from production migrations', async () => {
    await runMigrationsWithAdvisoryLock(dataSource);

    const rows: Array<{ table_name: string }> = await dataSource.query(`
      SELECT table_schema || '.' || table_name AS table_name
      FROM information_schema.tables
      WHERE table_schema IN (
        'identity', 'seller', 'listing', 'moderation', 'auction',
        'billing', 'entitlement', 'integration', 'contact', 'notification'
      )
      ORDER BY table_schema, table_name
    `);

    expect(rows.map(({ table_name }) => table_name)).toEqual(
      expect.arrayContaining([
        'identity.users',
        'identity.user_identities',
        'identity.role_grants',
        'identity.sessions',
        'seller.seller_profiles',
        'seller.seller_profile_versions',
        'seller.seller_verifications',
        'listing.listings',
        'listing.listing_versions',
        'listing.listing_media',
        'listing.publications',
        'moderation.listing_reviews',
        'auction.auctions',
        'auction.bids',
        'auction.auction_results',
        'billing.service_orders',
        'billing.provider_events',
        'entitlement.entitlements',
        'entitlement.entitlement_usages',
        'integration.command_idempotency',
        'integration.outbox_events',
        'integration.processed_events',
        'integration.audit_logs',
        'contact.consents',
        'contact.contact_grant_controls',
        'contact.contact_grants',
        'notification.notifications',
        'notification.delivery_attempts',
      ]),
    );
  });

  it('rejects a duplicate provider subject in the same provider scope', async () => {
    const queryRunner = dataSource.createQueryRunner();
    await queryRunner.connect();
    try {
      const firstUserId = await insertUser(queryRunner);
      const secondUserId = await insertUser(queryRunner);
      const providerSubject = `subject-${randomUUID()}`;
      await queryRunner.query(
        `INSERT INTO identity.user_identities
           (id, user_id, provider, provider_subject)
         VALUES ($1, $2, 'cognito', $3)`,
        [randomUUID(), firstUserId, providerSubject],
      );

      await expectSqlState(
        queryRunner.query(
          `INSERT INTO identity.user_identities
             (id, user_id, provider, provider_subject)
           VALUES ($1, $2, 'cognito', $3)`,
          [randomUUID(), secondUserId, providerSubject],
        ),
        '23505',
      );
    } finally {
      await queryRunner.release();
    }
  });

  it('checks the current seller profile version at commit and accepts a complete pair', async () => {
    const queryRunner = dataSource.createQueryRunner();
    await queryRunner.connect();
    const incompleteUserId = await insertUser(queryRunner);
    const incompleteSellerId = randomUUID();

    await queryRunner.startTransaction();
    await queryRunner.query(
      `INSERT INTO seller.seller_profiles (id, user_id, current_profile_version)
       VALUES ($1, $2, 1)`,
      [incompleteSellerId, incompleteUserId],
    );
    await expectSqlState(queryRunner.commitTransaction(), '23503');
    if (queryRunner.isTransactionActive) await queryRunner.rollbackTransaction();

    const completeUserId = await insertUser(queryRunner);
    const sellerId = await createSellerProfile(queryRunner, completeUserId);
    const rows: Array<{ current_profile_version: string }> = await queryRunner.query(
      `SELECT current_profile_version::text AS current_profile_version
       FROM seller.seller_profiles WHERE id = $1`,
      [sellerId],
    );
    expect(rows).toEqual([{ current_profile_version: '1' }]);
    await queryRunner.release();
  });

  it('rejects incoherent session expiry timestamps', async () => {
    const queryRunner = dataSource.createQueryRunner();
    await queryRunner.connect();
    try {
      const userId = await insertUser(queryRunner);
      await expectSqlState(
        queryRunner.query(
          `INSERT INTO identity.sessions
             (id, user_id, credential_hash, session_kind, created_at,
              absolute_expires_at, idle_expires_at, last_activity_at)
           VALUES ($1, $2, $3, 'USER', $4, $5, $6, $4)`,
          [
            randomUUID(),
            userId,
            `hash-${randomUUID()}`,
            '2026-11-12T10:00:00.000Z',
            '2026-11-13T10:00:00.000Z',
            '2026-11-14T10:00:00.000Z',
          ],
        ),
        '23514',
      );
    } finally {
      await queryRunner.release();
    }
  });

  it('rejects a seller verification performed by the profile owner', async () => {
    const queryRunner = dataSource.createQueryRunner();
    await queryRunner.connect();
    try {
      const ownerId = await insertUser(queryRunner);
      const sellerId = await createSellerProfile(queryRunner, ownerId);
      await expectSqlState(
        queryRunner.query(
          `INSERT INTO seller.seller_verifications
             (id, seller_id, profile_version, subject_user_id, reviewer_id, decision, reason)
           VALUES ($1, $2, 1, $3, $3, 'APPROVED', 'Fixture review')`,
          [randomUUID(), sellerId, ownerId],
        ),
        '23514',
      );
    } finally {
      await queryRunner.release();
    }
  });

  it('keeps the active auction slot while an auction is suspended', async () => {
    const queryRunner = dataSource.createQueryRunner();
    await queryRunner.connect();
    try {
      const sellerUserId = await insertUser(queryRunner);
      const sellerId = await createSellerProfile(queryRunner, sellerUserId);
      const listingId = await createListing(queryRunner, sellerId, sellerUserId);
      const firstAuctionId = await createAuction(
        queryRunner,
        listingId,
        sellerUserId,
        'SUSPENDED',
      );

      await expectSqlState(
        createAuction(queryRunner, listingId, sellerUserId, 'SCHEDULED'),
        '23505',
      );
      await queryRunner.query(
        `UPDATE auction.auctions SET status = 'CANCELLED' WHERE id = $1`,
        [firstAuctionId],
      );
      await expect(createAuction(queryRunner, listingId, sellerUserId)).resolves.toEqual(
        expect.any(String),
      );
    } finally {
      await queryRunner.release();
    }
  });

  it('rejects duplicate bid sequence numbers for one auction', async () => {
    const queryRunner = dataSource.createQueryRunner();
    await queryRunner.connect();
    try {
      const sellerUserId = await insertUser(queryRunner);
      const bidderA = await insertUser(queryRunner);
      const bidderB = await insertUser(queryRunner);
      const sellerId = await createSellerProfile(queryRunner, sellerUserId);
      const listingId = await createListing(queryRunner, sellerId, sellerUserId);
      const auctionId = await createAuction(queryRunner, listingId, sellerUserId);
      await queryRunner.query(
        `INSERT INTO auction.bids
           (id, auction_id, bidder_id, amount, sequence_no, bidder_suspension_epoch, command_id)
         VALUES ($1, $2, $3, 2000, 1, 0, $4)`,
        [randomUUID(), auctionId, bidderA, randomUUID()],
      );
      await expectSqlState(
        queryRunner.query(
          `INSERT INTO auction.bids
             (id, auction_id, bidder_id, amount, sequence_no, bidder_suspension_epoch, command_id)
           VALUES ($1, $2, $3, 3000, 1, 0, $4)`,
          [randomUUID(), auctionId, bidderB, randomUUID()],
        ),
        '23505',
      );
    } finally {
      await queryRunner.release();
    }
  });

  it('rejects a leader from another auction and a winner different from the winning bidder', async () => {
    const queryRunner = dataSource.createQueryRunner();
    await queryRunner.connect();
    try {
      const sellerUserId = await insertUser(queryRunner);
      const bidderId = await insertUser(queryRunner);
      const otherUserId = await insertUser(queryRunner);
      const sellerId = await createSellerProfile(queryRunner, sellerUserId);
      const firstListingId = await createListing(queryRunner, sellerId, sellerUserId);
      const secondListingId = await createListing(queryRunner, sellerId, sellerUserId);
      const firstAuctionId = await createAuction(queryRunner, firstListingId, sellerUserId);
      const secondAuctionId = await createAuction(queryRunner, secondListingId, sellerUserId);
      const firstBidId = randomUUID();
      const secondBidId = randomUUID();
      await queryRunner.query(
        `INSERT INTO auction.bids
           (id, auction_id, bidder_id, amount, sequence_no, bidder_suspension_epoch, command_id)
         VALUES ($1, $2, $3, 2000, 1, 0, $4),
                ($5, $6, $3, 2000, 1, 0, $7)`,
        [firstBidId, firstAuctionId, bidderId, randomUUID(), secondBidId, secondAuctionId, randomUUID()],
      );

      await expectSqlState(
        queryRunner.query(
          `UPDATE auction.auctions SET leading_bid_id = $1 WHERE id = $2`,
          [secondBidId, firstAuctionId],
        ),
        '23503',
      );
      await expectSqlState(
        queryRunner.query(
          `INSERT INTO auction.auction_results
             (id, auction_id, terminal_state, winning_bid_id, winner_id, final_amount)
           VALUES ($1, $2, 'ENDED', $3, $4, 2000)`,
          [randomUUID(), firstAuctionId, firstBidId, otherUserId],
        ),
        '23503',
      );
    } finally {
      await queryRunner.release();
    }
  });

  it('deduplicates provider events within provider and merchant scope', async () => {
    const queryRunner = dataSource.createQueryRunner();
    await queryRunner.connect();
    try {
      const dedupKey = `event-${randomUUID()}`;
      const values = ['sandbox', 'merchant-fixture', dedupKey, 'a'.repeat(64)];
      await queryRunner.query(
        `INSERT INTO billing.provider_events
           (id, provider, merchant_scope, dedup_key, evidence_digest)
         VALUES ($1, $2, $3, $4, $5)`,
        [randomUUID(), ...values],
      );
      await expectSqlState(
        queryRunner.query(
          `INSERT INTO billing.provider_events
             (id, provider, merchant_scope, dedup_key, evidence_digest)
           VALUES ($1, $2, $3, $4, $5)`,
          [randomUUID(), ...values],
        ),
        '23505',
      );
    } finally {
      await queryRunner.release();
    }
  });

  it('prevents double entitlement usage and duplicate idempotency scope', async () => {
    const queryRunner = dataSource.createQueryRunner();
    await queryRunner.connect();
    try {
      const fixture = await createBillingFixture(queryRunner);
      const publicationId = randomUUID();
      await queryRunner.query(
        `INSERT INTO listing.publications
           (id, listing_id, listing_version, auction_id, seller_user_id,
            seller_account_epoch, seller_profile_epoch)
         VALUES ($1, $2, 1, $3, $4, 0, 0)`,
        [publicationId, fixture.listingId, fixture.auctionId, fixture.sellerUserId],
      );
      await queryRunner.query(
        `INSERT INTO entitlement.entitlement_usages
           (id, entitlement_id, publication_id)
         VALUES ($1, $2, $3)`,
        [randomUUID(), fixture.entitlementId, publicationId],
      );
      await expectSqlState(
        queryRunner.query(
          `INSERT INTO entitlement.entitlement_usages
             (id, entitlement_id, publication_id)
           VALUES ($1, $2, $3)`,
          [randomUUID(), fixture.entitlementId, publicationId],
        ),
        '23505',
      );

      const idempotencyKey = randomUUID();
      const hash = 'b'.repeat(64);
      await queryRunner.query(
        `INSERT INTO integration.command_idempotency
           (id, actor_id, operation, idempotency_key, request_hash)
         VALUES ($1, $2, 'fixture.operation', $3, $4)`,
        [randomUUID(), fixture.sellerUserId, idempotencyKey, hash],
      );
      await expectSqlState(
        queryRunner.query(
          `INSERT INTO integration.command_idempotency
             (id, actor_id, operation, idempotency_key, request_hash)
           VALUES ($1, $2, 'fixture.operation', $3, $4)`,
          [randomUUID(), fixture.sellerUserId, idempotencyKey, hash],
        ),
        '23505',
      );
    } finally {
      await queryRunner.release();
    }
  });

  it('rolls back an authoritative mutation and its outbox event together', async () => {
    const unitOfWork = new TypeOrmUnitOfWork(dataSource);
    const auditId = randomUUID();
    const eventId = randomUUID();

    await expect(
      unitOfWork.execute(async (manager) => {
        await manager.query(
          `INSERT INTO integration.audit_logs
             (id, action, resource_type, reason)
           VALUES ($1, 'fixture.changed', 'fixture', 'Rollback probe')`,
          [auditId],
        );
        await manager.query(
          `INSERT INTO integration.outbox_events
             (event_id, aggregate_type, aggregate_id, aggregate_version,
              event_type, schema_version, payload)
           VALUES ($1, 'fixture', $2, 1, 'fixture.changed.v1', 1, '{}'::jsonb)`,
          [eventId, randomUUID()],
        );
        throw new Error('intentional domain and outbox rollback');
      }),
    ).rejects.toThrow('intentional domain and outbox rollback');

    const rows: Array<{ audit_count: string; event_count: string }> = await dataSource.query(
      `SELECT
         (SELECT count(*) FROM integration.audit_logs WHERE id = $1)::text AS audit_count,
         (SELECT count(*) FROM integration.outbox_events WHERE event_id = $2)::text AS event_count`,
      [auditId, eventId],
    );
    expect(rows).toEqual([{ audit_count: '0', event_count: '0' }]);
  });

  it('returns PostgreSQL BIGINT values as decimal strings at the driver boundary', async () => {
    const aggregateVersion = '9007199254740993';
    const eventId = randomUUID();
    await dataSource.query(
      `INSERT INTO integration.outbox_events
         (event_id, aggregate_type, aggregate_id, aggregate_version,
          event_type, schema_version, payload)
       VALUES ($1, 'fixture', $2, $3, 'fixture.bigint.v1', 1, '{}'::jsonb)`,
      [eventId, randomUUID(), aggregateVersion],
    );

    const rows: Array<{ aggregate_version: string }> = await dataSource.query(
      `SELECT aggregate_version
       FROM integration.outbox_events
       WHERE event_id = $1`,
      [eventId],
    );
    expect(rows).toEqual([{ aggregate_version: aggregateVersion }]);
    expect(typeof rows[0]?.aggregate_version).toBe('string');
  });

  it('keeps the reviewed hot-path indexes usable by representative query shapes', async () => {
    const queryRunner = dataSource.createQueryRunner();
    await queryRunner.connect();
    try {
      await queryRunner.query(`SET enable_seqscan = off`);
      const dueAuctionPlan = await queryRunner.query(
        `EXPLAIN (FORMAT JSON)
         SELECT id
         FROM auction.auctions
         WHERE status = 'LIVE'
           AND ends_at <= clock_timestamp()
         ORDER BY ends_at, id
         LIMIT 100`,
      );
      const bidHistoryPlan = await queryRunner.query(
        `EXPLAIN (FORMAT JSON)
         SELECT id, sequence_no, amount
         FROM auction.bids
         WHERE auction_id = $1
         ORDER BY sequence_no DESC
         LIMIT 50`,
        [randomUUID()],
      );
      const outboxPlan = await queryRunner.query(
        `EXPLAIN (FORMAT JSON)
         SELECT event_id
         FROM integration.outbox_events
         WHERE published_at IS NULL
         ORDER BY occurred_at, event_id
         LIMIT 100`,
      );

      expect(JSON.stringify(dueAuctionPlan)).toContain('ix_auction_due');
      expect(JSON.stringify(bidHistoryPlan)).toContain('ix_auction_bids_history');
      expect(JSON.stringify(outboxPlan)).toContain('ix_integration_outbox_pending');
    } finally {
      await queryRunner.query(`RESET enable_seqscan`);
      await queryRunner.release();
    }
  });

  it('replays idempotently and can revert then re-apply the listing snapshot and moderation migrations', async () => {
    await expect(runMigrationsWithAdvisoryLock(dataSource)).resolves.toEqual([]);

    const snapshotIndex = async () => dataSource.query(
      "SELECT to_regclass('listing.uq_listing_media_manifests_submitted_version') IS NOT NULL AS present",
    );
    expect(await snapshotIndex()).toEqual([{ present: true }]);
    await dataSource.undoLastMigration({ transaction: 'all' });
    expect(await snapshotIndex()).toEqual([{ present: false }]);
    await dataSource.undoLastMigration({ transaction: 'all' });
    const schemasAfterRevert: Array<{ step_up_exists: boolean; media_exists: boolean; cancellation_column_exists: boolean;
      review_permission_exists: boolean; suspend_permission_exists: boolean }> = await dataSource.query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'identity' AND table_name = 'step_up_attempts'
       ) AS step_up_exists,
       EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'listing' AND table_name = 'media_manifests'
       ) AS media_exists,
       EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'listing' AND table_name = 'media_upload_intents'
           AND column_name = 'cancelled_at'
       ) AS cancellation_column_exists,
       EXISTS (SELECT 1 FROM identity.permissions WHERE code='listing.review') AS review_permission_exists,
       EXISTS (SELECT 1 FROM identity.permissions WHERE code='listing.suspend') AS suspend_permission_exists`,
    );
    expect(schemasAfterRevert).toEqual([{ step_up_exists: true, media_exists: true, cancellation_column_exists: true,
      review_permission_exists: false, suspend_permission_exists: false }]);

    const reapplied = await runMigrationsWithAdvisoryLock(dataSource);
    expect(reapplied.map(({ name }) => name)).toEqual([
      'AddListingModerationPermissions1795300000000',
      'FreezeSubmittedListingSnapshots1795400000000',
    ]);
    expect(await snapshotIndex()).toEqual([{ present: true }]);
    const schemasAfterReapply: Array<{ step_up_exists: boolean; media_exists: boolean; cancellation_column_exists: boolean;
      review_permission_exists: boolean; suspend_permission_exists: boolean }> = await dataSource.query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'identity' AND table_name = 'step_up_attempts'
       ) AS step_up_exists,
       EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'listing' AND table_name = 'media_manifests'
       ) AS media_exists,
       EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'listing' AND table_name = 'media_upload_intents'
           AND column_name = 'cancelled_at'
       ) AS cancellation_column_exists,
       EXISTS (SELECT 1 FROM identity.permissions WHERE code='listing.review') AS review_permission_exists,
       EXISTS (SELECT 1 FROM identity.permissions WHERE code='listing.suspend') AS suspend_permission_exists`,
    );
    expect(schemasAfterReapply).toEqual([{ step_up_exists: true, media_exists: true, cancellation_column_exists: true,
      review_permission_exists: true, suspend_permission_exists: true }]);
  });
});
