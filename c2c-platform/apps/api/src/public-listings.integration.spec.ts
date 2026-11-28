import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { createDisposableTestDatabase } from '../../../packages/backend/test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../packages/backend/src/infrastructure/database/migration-runner';
import {
  PUBLIC_LISTING_READ_CLOCK,
  ReadPublicListingCollection,
} from '../../../packages/backend/src/modules/listing/application/public-listing-read';
import { SystemPublicListingReadClock } from '../../../packages/backend/src/modules/listing/infrastructure/time/system-public-listing-read-clock';
import { AppModule } from './app.module';

describe('Public listings production HTTP composition', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  let moduleRef: TestingModule;
  let productionModuleRef: TestingModule;
  let app: INestApplication;
  let previousDatabaseUrl: string | undefined;
  let readAt = new Date('2026-11-22T05:00:00.000Z');
  const fixturePublicationIds: string[] = [];

  async function createPublishedListingFixture({
    category = 'electronics', condition = 'used-good', price = 12000,
  } = {}): Promise<{
    publicationId: string;
    listingId: string;
    auctionId: string;
    serviceOrderId: string;
    entitlementId: string;
  }> {
    const publicationId = randomUUID();
    fixturePublicationIds.push(publicationId);
    const listingId = randomUUID();
    const auctionId = randomUUID();
    const userId = randomUUID();
    const reviewerId = randomUUID();
    const sellerId = randomUUID();
    const orderId = randomUUID();
    const entitlementId = randomUUID();
    const manifestId = randomUUID();
    const uploadIntentId = randomUUID();
    const assetId = randomUUID();
    const queryRunner = db.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      await queryRunner.query(`INSERT INTO identity.users(id,account_status,email_verified,suspension_epoch)
        VALUES($1,'ACTIVE',true,0),($2,'ACTIVE',true,0)`, [userId, reviewerId]);
      await queryRunner.query(`INSERT INTO seller.seller_profiles
        (id,user_id,current_profile_version,status,suspension_epoch)
        VALUES($1,$2,1,'APPROVED',0)`, [sellerId, userId]);
      await queryRunner.query(`INSERT INTO seller.seller_profile_versions
        (seller_id,version,fake_display_name,fake_description)
        VALUES($1,1,'Fixture seller','Seller profile for public read integration')`, [sellerId]);
      await queryRunner.query(`INSERT INTO seller.seller_verifications
        (id,seller_id,profile_version,subject_user_id,reviewer_id,decision,reason)
        VALUES($1,$2,1,$3,$4,'APPROVED','Fixture seller approval')`,
      [randomUUID(), sellerId, userId, reviewerId]);
      await queryRunner.query(`INSERT INTO listing.listings
        (id,seller_id,seller_user_id,current_version,status)
        VALUES($1,$2,$3,1,'PUBLISHED')`, [listingId, sellerId, userId]);
      await queryRunner.query(`INSERT INTO listing.listing_versions
        (listing_id,version,title,description,category_code,condition_code)
        VALUES($1,1,'Fixture auction listing','Public description for a verified auction listing',
          $2,$3)`, [listingId, category, condition]);
      await queryRunner.query(`INSERT INTO listing.media_manifests
        (id,listing_id,listing_version,owner_user_id,revision,state,is_current)
        VALUES($1,$2,1,$3,1,'DRAFT',true)`, [manifestId, listingId, userId]);
      const sourceChecksum = 'f'.repeat(64);
      await queryRunner.query(`WITH upload_time AS MATERIALIZED (SELECT clock_timestamp() AS at)
        INSERT INTO listing.media_upload_intents
          (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
           quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,
           expires_at,reconciliation_until,source_version_id,source_sha256,storage_completed_at,
           event_received_at,admitted_at,processing_deadline,created_at,updated_at)
        SELECT $1,$2,$3,1,$4,1,'public-read-fixture',$6,128,'image/png',$5,'ADMITTED',
          upload_time.at + interval '10 minutes',upload_time.at + interval '24 hours 10 minutes',
          'fixture-version-1',$5,upload_time.at,upload_time.at,upload_time.at,
          upload_time.at + interval '1 hour',upload_time.at,upload_time.at FROM upload_time`,
      [uploadIntentId, userId, listingId, manifestId, sourceChecksum, `fixture/${uploadIntentId}`]);
      await queryRunner.query(`WITH asset_time AS MATERIALIZED (SELECT clock_timestamp() AS at)
        INSERT INTO listing.media_assets
          (id,upload_intent_id,owner_user_id,listing_id,source_bucket,source_key,source_version_id,
           source_sha256,original_bytes,detected_content_type,width,height,processor_version,state,created_at,updated_at)
        SELECT $1,$2,$3,$4,'public-read-fixture',$6,'fixture-version-1',$5,128,
          'image/png',1,1,'fixture-processor','READY',asset_time.at,asset_time.at FROM asset_time`,
      [assetId, uploadIntentId, userId, listingId, sourceChecksum, `fixture/${uploadIntentId}`]);
      await queryRunner.query(`INSERT INTO listing.media_manifest_items
        (id,manifest_id,listing_id,listing_version,owner_user_id,asset_id,position)
        VALUES($1,$2,$3,1,$4,$5,0)`, [randomUUID(), manifestId, listingId, userId, assetId]);
      await queryRunner.query(`UPDATE listing.listing_versions
        SET submitted_at=clock_timestamp() WHERE listing_id=$1 AND version=1`, [listingId]);
      await queryRunner.query(`UPDATE listing.media_manifests
        SET state='SUBMITTED',submitted_at=(SELECT submitted_at FROM listing.listing_versions
          WHERE listing_id=$2 AND version=1) WHERE id=$1`, [manifestId, listingId]);
      await queryRunner.query(`INSERT INTO moderation.listing_reviews
        (id,listing_id,listing_version,subject_user_id,reviewer_id,decision,reason)
        VALUES($1,$2,1,$3,$4,'APPROVED','Fixture listing approval')`,
      [randomUUID(), listingId, userId, reviewerId]);
      await queryRunner.query(`WITH auction_time AS MATERIALIZED (SELECT clock_timestamp() AS at)
        INSERT INTO auction.auctions
          (id,listing_id,listing_version,seller_user_id,starts_at,initial_ends_at,ends_at,status,
           starting_price,increment,current_price,seller_account_epoch,seller_profile_epoch)
        SELECT $1,$2,1,$3,auction_time.at + interval '1 hour',auction_time.at + interval '2 hours',
          auction_time.at + interval '2 hours','SCHEDULED',10000,1000,$4,0,0 FROM auction_time`,
      [auctionId, listingId, userId, price]);
      await queryRunner.query(`WITH order_time AS MATERIALIZED (SELECT clock_timestamp() AS at)
        INSERT INTO billing.service_orders
          (id,seller_id,listing_id,auction_id,amount_snapshot,currency,application_state,version,
           created_at,expires_at,updated_at)
        SELECT $1,$2,$3,$4,10000,'VND','PAID',1,order_time.at,
          order_time.at + interval '30 minutes',order_time.at FROM order_time`,
      [orderId, sellerId, listingId, auctionId]);
      await queryRunner.query(`WITH grant_time AS MATERIALIZED (SELECT clock_timestamp() AS at)
        INSERT INTO entitlement.entitlements
          (id,order_id,seller_id,listing_id,auction_id,granted_at,expires_at)
        SELECT $1,$2,$3,$4,$5,grant_time.at,grant_time.at + interval '30 days' FROM grant_time`,
      [entitlementId, orderId, sellerId, listingId, auctionId]);
      await queryRunner.query(`INSERT INTO listing.publications
        (id,listing_id,listing_version,auction_id,seller_user_id,seller_account_epoch,seller_profile_epoch)
        VALUES($1,$2,1,$3,$4,0,0)`, [publicationId, listingId, auctionId, userId]);
      await queryRunner.query(`INSERT INTO entitlement.entitlement_usages
        (id,entitlement_id,publication_id,consumed_at)
        VALUES($1,$2,$3,clock_timestamp())`, [randomUUID(), entitlementId, publicationId]);
      await queryRunner.commitTransaction();
      return { publicationId, listingId, auctionId, serviceOrderId: orderId, entitlementId };
    } catch (error) {
      if (queryRunner.isTransactionActive) await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
    previousDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = (db.options as { url: string }).url;
    productionModuleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    expect(productionModuleRef.get(PUBLIC_LISTING_READ_CLOCK)).toBeInstanceOf(SystemPublicListingReadClock);
    expect(productionModuleRef.get(ReadPublicListingCollection)).toBeInstanceOf(ReadPublicListingCollection);
    await productionModuleRef.close();
    moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PUBLIC_LISTING_READ_CLOCK)
      .useValue({ now: () => readAt })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (dispose) await dispose();
  });

  afterEach(async () => {
    if (fixturePublicationIds.length > 0) {
      await db.query(`UPDATE listing.publications SET hidden_at=GREATEST(clock_timestamp(),published_at)
        WHERE id = ANY($1::uuid[])`, [fixturePublicationIds]);
      fixturePublicationIds.length = 0;
    }
  });

  it('reads an approved, published, paid and unexpired auction through the public Nest module', async () => {
    const fixture = await createPublishedListingFixture();
    await request(app.getHttpServer())
      .get(`/api/v1/listings/${fixture.publicationId}`)
      .expect(200)
      .expect('Cache-Control', 'no-store')
      .expect(({ body }) => {
        expect(body).toEqual({
          publicationId: fixture.publicationId,
          title: 'Fixture auction listing',
          description: 'Public description for a verified auction listing',
          categoryCode: 'electronics',
          conditionCode: 'used-good',
          currentPrice: '12000',
          auctionStatus: 'SCHEDULED',
          startsAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
          endsAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
          publishedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
        });
      });
    await db.query('UPDATE listing.publications SET hidden_at=clock_timestamp() WHERE id=$1::uuid', [fixture.publicationId]);
  });

  it('uses the same safe error contract for invalid IDs and invisible publications', async () => {
    await request(app.getHttpServer())
      .get('/api/v1/listings/not-a-uuid')
      .expect('Cache-Control', 'no-store')
      .expect(400)
      .expect(({ body }) => expect(body).toMatchObject({ code: 'VALIDATION_ERROR' }));
    await request(app.getHttpServer())
      .get(`/api/v1/listings/${randomUUID()}`)
      .expect('Cache-Control', 'no-store')
      .expect(404)
      .expect(({ body }) => expect(body).toMatchObject({ code: 'NOT_FOUND' }));
  });

  it('includes a currently live auction through the same public visibility contract', async () => {
    const fixture = await createPublishedListingFixture();
    await db.query(`UPDATE auction.auctions SET status='LIVE',starts_at=clock_timestamp()-interval '5 minutes'
      WHERE id=$1::uuid`, [fixture.auctionId]);
    await db.query(`UPDATE listing.publications SET published_at=clock_timestamp()-interval '1 hour'
      WHERE id=$1::uuid`, [fixture.publicationId]);
    readAt = new Date('2026-11-22T05:00:00.000Z');

    await request(app.getHttpServer())
      .get(`/api/v1/listings/${fixture.publicationId}`)
      .expect(200)
      .expect(({ body }) => expect(body.auctionStatus).toBe('LIVE'));
  });

  it('lists only visible publications with stable microsecond cursor pagination', async () => {
    const older = await createPublishedListingFixture();
    const tiedOne = await createPublishedListingFixture();
    const tiedTwo = await createPublishedListingFixture();
    const hidden = await createPublishedListingFixture();
    await db.query(`WITH publication_time AS MATERIALIZED
        (SELECT date_trunc('milliseconds',clock_timestamp() - interval '1 minute') AS at)
      UPDATE listing.publications publication
      SET published_at=publication_time.at + offsets.delta,
          hidden_at=CASE WHEN offsets.id=$4::uuid THEN publication_time.at + offsets.delta END
      FROM publication_time, (VALUES
        ($1::uuid, interval '0 microseconds'), ($2::uuid, interval '1 microsecond'),
        ($3::uuid, interval '1 microsecond'), ($4::uuid, interval '2 microseconds')
      ) AS offsets(id, delta)
      WHERE publication.id=offsets.id`, [older.publicationId, tiedOne.publicationId, tiedTwo.publicationId, hidden.publicationId]);
    expect(await db.query(`SELECT
        tied.published_at - older.published_at = interval '1 microsecond' AS one_microsecond_apart,
        date_trunc('milliseconds', tied.published_at) = date_trunc('milliseconds', older.published_at) AS same_millisecond
      FROM listing.publications older, listing.publications tied
      WHERE older.id=$1 AND tied.id=$2`, [older.publicationId, tiedOne.publicationId]))
      .toEqual([{ one_microsecond_apart: true, same_millisecond: true }]);

    const visibleOrder: Array<{ id: string }> = await db.query(`SELECT id::text AS id
      FROM listing.publications WHERE id IN ($1::uuid,$2::uuid,$3::uuid)
      ORDER BY published_at DESC,id DESC`, [older.publicationId, tiedOne.publicationId, tiedTwo.publicationId]);
    const first = await request(app.getHttpServer())
      .get('/api/v1/listings?limit=1&category=electronics&condition=used-good&minPrice=12000&maxPrice=12000')
      .expect(200)
      .expect('Cache-Control', 'no-store');
    expect(first.body.items.map((item: { publicationId: string }) => item.publicationId))
      .toEqual([visibleOrder[0]!.id]);
    expect(first.body.nextCursor).toEqual(expect.any(String));

    const second = await request(app.getHttpServer())
      .get(`/api/v1/listings?limit=1&category=electronics&condition=used-good&minPrice=12000&maxPrice=12000&cursor=${encodeURIComponent(first.body.nextCursor)}`)
      .expect('Cache-Control', 'no-store')
      .expect(200);
    const third = await request(app.getHttpServer())
      .get(`/api/v1/listings?limit=1&category=electronics&condition=used-good&minPrice=12000&maxPrice=12000&cursor=${encodeURIComponent(second.body.nextCursor)}`)
      .expect('Cache-Control', 'no-store')
      .expect(200);
    expect([
      ...first.body.items.map((item: { publicationId: string }) => item.publicationId),
      ...second.body.items.map((item: { publicationId: string }) => item.publicationId),
      ...third.body.items.map((item: { publicationId: string }) => item.publicationId),
    ]).toEqual(visibleOrder.map(({ id }) => id));
    expect(first.body.items.some((item: { publicationId: string }) => item.publicationId === hidden.publicationId))
      .toBe(false);
    expect(Object.keys(first.body.items[0]).sort()).toEqual([
      'auctionStatus', 'categoryCode', 'conditionCode', 'currentPrice', 'description',
      'endsAt', 'publicationId', 'publishedAt', 'startsAt', 'title',
    ]);
    expect(third.body.nextCursor).toBeNull();
  });

  it('excludes independently mismatched category, condition, and price while including both price bounds', async () => {
    const lower = await createPublishedListingFixture({ price: 12000 });
    const upper = await createPublishedListingFixture({ price: 13000 });
    await createPublishedListingFixture({ category: 'books' });
    await createPublishedListingFixture({ condition: 'used-fair' });
    await createPublishedListingFixture({ price: 11999 });
    await createPublishedListingFixture({ price: 13001 });

    const unfiltered = await request(app.getHttpServer()).get('/api/v1/listings').expect(200);
    expect(unfiltered.body.items).toHaveLength(6);
    const filtered = await request(app.getHttpServer())
      .get('/api/v1/listings?category=electronics&condition=used-good&minPrice=12000&maxPrice=13000')
      .expect(200);
    expect(filtered.body.items.map((item: { publicationId: string }) => item.publicationId).sort())
      .toEqual([lower.publicationId, upper.publicationId].sort());
  });

  it('rejects invalid, duplicate, and filter-mismatched collection queries safely', async () => {
    const invalidYearCursor = Buffer.from(JSON.stringify({
      version: 1,
      filters: {},
      after: { publishedAt: '0000-01-01T00:00:00.000000Z', publicationId: randomUUID() },
    })).toString('base64url');
    for (const path of [
      `/api/v1/listings?cursor=${invalidYearCursor}`,
      '/api/v1/listings?minPrice=20000&maxPrice=10000',
      '/api/v1/listings?limit=51',
      '/api/v1/listings?maxPrice=1000000000001',
      '/api/v1/listings?unknown=value',
      '/api/v1/listings?limit=1&limit=2',
      '/api/v1/listings?cursor=not-a-cursor',
    ]) {
      await request(app.getHttpServer())
        .get(path)
        .expect('Cache-Control', 'no-store')
        .expect(400)
        .expect(({ body }) => expect(body).toMatchObject({
          code: 'VALIDATION_ERROR',
          message: 'Request input is invalid.',
        }));
    }

    await createPublishedListingFixture();
    await createPublishedListingFixture();
    const page = await request(app.getHttpServer())
      .get('/api/v1/listings?limit=1')
      .expect(200);
    const cursor = encodeURIComponent(page.body.nextCursor);
    await request(app.getHttpServer())
      .get(`/api/v1/listings?category=books&limit=1&cursor=${cursor}`)
      .expect('Cache-Control', 'no-store')
      .expect(400);
  });

  it('uses the documented default page size and accepts the maximum page size', async () => {
    for (let index = 0; index < 21; index += 1) await createPublishedListingFixture();

    const defaultPage = await request(app.getHttpServer())
      .get('/api/v1/listings')
      .expect('Cache-Control', 'no-store')
      .expect(200);
    expect(defaultPage.body.items).toHaveLength(20);
    expect(defaultPage.body.nextCursor).toEqual(expect.any(String));

    const maximumPage = await request(app.getHttpServer())
      .get('/api/v1/listings?limit=50')
      .expect('Cache-Control', 'no-store')
      .expect(200);
    expect(maximumPage.body.items).toHaveLength(21);
    expect(maximumPage.body.nextCursor).toBeNull();
  });

  it('revalidates publication, eligibility, entitlement, payment, and auction visibility on every read', async () => {
    const hiddenCases: Array<{
      change: (fixture: {
        publicationId: string;
        listingId: string;
        auctionId: string;
        serviceOrderId: string;
        entitlementId: string;
      }) => Promise<unknown>;
    }> = [
      {
        change: async ({ listingId }) => db.query("UPDATE listing.listings SET status='SUSPENDED' WHERE id=$1::uuid", [listingId]),
      },
      {
        change: async ({ listingId }) => db.query(`UPDATE seller.seller_profiles seller SET suspension_epoch=suspension_epoch+1
          FROM listing.listings listing WHERE listing.id=$1::uuid AND seller.id=listing.seller_id`, [listingId]),
      },
      {
        change: async ({ listingId }) => db.query(`UPDATE identity.users account SET account_status='SUSPENDED'
          FROM listing.listings listing WHERE listing.id=$1::uuid AND account.id=listing.seller_user_id`, [listingId]),
      },
      {
        change: async ({ publicationId }) => db.query('UPDATE listing.publications SET hidden_at=clock_timestamp() WHERE id=$1::uuid', [publicationId]),
      },
      {
        change: async ({ publicationId }) => db.query(`UPDATE listing.publications
          SET published_at=clock_timestamp()+interval '1 minute' WHERE id=$1::uuid`, [publicationId]),
      },
      {
        change: async ({ auctionId, publicationId }) => {
          await db.query(`UPDATE auction.auctions SET starts_at=clock_timestamp()-interval '30 minutes'
            WHERE id=$1::uuid`, [auctionId]);
          return db.query(`UPDATE listing.publications publication SET published_at=auction.starts_at+interval '1 minute'
            FROM auction.auctions auction WHERE publication.id=$1::uuid AND auction.id=publication.auction_id`, [publicationId]);
        },
      },
      {
        change: async ({ publicationId }) => db.query(`UPDATE entitlement.entitlements entitlement
          SET blocked_at=clock_timestamp(),blocked_reason='fixture revocation'
          FROM entitlement.entitlement_usages usage WHERE usage.publication_id=$1::uuid AND entitlement.id=usage.entitlement_id`, [publicationId]),
      },
      {
        change: async ({ entitlementId }) => {
          const other = await createPublishedListingFixture();
          await db.query('UPDATE listing.publications SET hidden_at=GREATEST(clock_timestamp(),published_at) WHERE id=$1::uuid', [other.publicationId]);
          return db.query('UPDATE entitlement.entitlements SET auction_id=$2::uuid WHERE id=$1::uuid', [entitlementId, other.auctionId]);
        },
      },
      {
        change: async ({ listingId }) => {
          await db.transaction(async (manager) => {
            await manager.query(`INSERT INTO listing.listing_versions
              (listing_id,version,title,description,category_code,condition_code)
              SELECT listing_id,2,title,description,category_code,condition_code
              FROM listing.listing_versions WHERE listing_id=$1::uuid AND version=1`, [listingId]);
            await manager.query('UPDATE listing.listings SET current_version=2 WHERE id=$1::uuid', [listingId]);
          });
        },
      },
      {
        change: async ({ entitlementId }) => db.query(`UPDATE entitlement.entitlement_usages usage
          SET consumed_at=entitlement.expires_at FROM entitlement.entitlements entitlement
          WHERE usage.entitlement_id=entitlement.id AND entitlement.id=$1::uuid`, [entitlementId]),
      },
      {
        change: async ({ serviceOrderId }) => {
          const other = await createPublishedListingFixture();
          await db.query('UPDATE listing.publications SET hidden_at=GREATEST(clock_timestamp(),published_at) WHERE id=$1::uuid', [other.publicationId]);
          return db.query('UPDATE billing.service_orders SET auction_id=$2::uuid WHERE id=$1::uuid', [serviceOrderId, other.auctionId]);
        },
      },
      {
        change: async ({ publicationId }) => db.query(`UPDATE billing.service_orders service_order SET application_state='NEEDS_REVIEW'
          FROM entitlement.entitlement_usages usage JOIN entitlement.entitlements entitlement ON entitlement.id=usage.entitlement_id
          WHERE usage.publication_id=$1::uuid AND service_order.id=entitlement.order_id`, [publicationId]),
      },
      {
        change: async ({ auctionId, publicationId }) => {
          await db.query(`UPDATE auction.auctions SET
            starts_at=clock_timestamp()-interval '3 hours',
            initial_ends_at=clock_timestamp()-interval '1 hour',
            ends_at=clock_timestamp()-interval '1 hour',
            status='LIVE' WHERE id=$1::uuid`, [auctionId]);
          return db.query(`UPDATE listing.publications SET published_at=clock_timestamp()-interval '4 hours'
            WHERE id=$1::uuid`, [publicationId]);
        },
      },
    ];

    for (const hiddenCase of hiddenCases) {
      const fixture = await createPublishedListingFixture();
      await hiddenCase.change(fixture);
      await request(app.getHttpServer())
        .get(`/api/v1/listings/${fixture.publicationId}`)
        .expect('Cache-Control', 'no-store')
        .expect(404);
    }

    const collection = await request(app.getHttpServer())
      .get('/api/v1/listings?limit=50')
      .expect(200);
    const listedPublicationIds = collection.body.items.map((item: { publicationId: string }) => item.publicationId);
    expect(fixturePublicationIds.filter((id) => listedPublicationIds.includes(id))).toEqual([]);
  });

  it('returns a safe unavailable response outside Vietnam operating hours', async () => {
    readAt = new Date('2026-11-22T16:00:00.000Z');
    const fixture = await createPublishedListingFixture();
    await request(app.getHttpServer())
      .get(`/api/v1/listings/${fixture.publicationId}`)
      .expect('Cache-Control', 'no-store')
      .expect(503)
      .expect(({ body }) => expect(body).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Service is temporarily unavailable.',
      }));
    await request(app.getHttpServer())
      .get('/api/v1/listings')
      .expect('Cache-Control', 'no-store')
      .expect(503)
      .expect(({ body }) => expect(body).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Service is temporarily unavailable.',
      }));
    readAt = new Date('2026-11-22T05:00:00.000Z');
  });

  it('keeps a publication visible when the entitlement expires after valid consumption', async () => {
    const fixture = await createPublishedListingFixture();
    await db.transaction(async (manager) => {
      await manager.query(`UPDATE entitlement.entitlements
        SET granted_at=now()-interval '31 days', expires_at=now()-interval '31 days'+interval '30 days'
        WHERE id=$1::uuid`, [fixture.entitlementId]);
      await manager.query(`UPDATE entitlement.entitlement_usages
        SET consumed_at=now()-interval '2 days' WHERE entitlement_id=$1::uuid`, [fixture.entitlementId]);
    });
    await request(app.getHttpServer()).get(`/api/v1/listings/${fixture.publicationId}`).expect(200);
    await request(app.getHttpServer()).get('/api/v1/listings').expect(200)
      .expect(({ body }) => expect(body.items).toEqual([expect.objectContaining({ publicationId: fixture.publicationId })]));
  });

  it('returns 503 from both routes when the public database pool is offline', async () => {
    const productionDatabase = app.get(DataSource);
    await productionDatabase.destroy();
    try {
      for (const path of ['/api/v1/listings', `/api/v1/listings/${randomUUID()}`]) {
        await request(app.getHttpServer()).get(path)
          .expect(503)
          .expect('Cache-Control', 'no-store')
          .expect(({ body }) => expect(body).toMatchObject({ code: 'SERVICE_UNAVAILABLE' }));
      }
    } finally {
      await productionDatabase.initialize();
    }
  });
});
