import { randomUUID } from 'node:crypto';

import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Test } from '@nestjs/testing';
import { DataSource, type DataSourceOptions } from 'typeorm';

import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { ProcessListingMediaJob } from '../../application/process-listing-media-job';
import { PostgresStaleUploadIntentExpiryStore } from '../database/postgres-stale-upload-intent-expiry-store';
import { ExpireStaleUploadIntentsRuntime } from './expire-stale-upload-intents.runtime';
import { ListingMediaProcessingModule } from './listing-media-processing.module';
import { MediaProcessingWorkerRuntime } from './media-processing-worker.runtime';

describe('ListingMediaProcessingModule production registration contract', () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let dataSource: DataSource;
  let dispose: () => Promise<void>;

  beforeAll(async () => {
    ({ dataSource, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(dataSource);
    process.env.DATABASE_URL = String((dataSource.options as Extract<DataSourceOptions, { type: 'postgres' }>).url);
  });

  afterAll(async () => {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (dispose) await dispose();
  });

  it('registers the production processor and drains its poll loop on context shutdown', async () => {
    const app = await NestFactory.createApplicationContext(
      ListingMediaProcessingModule.register({
        enabled: true,
        region: 'ap-southeast-1',
        quarantineBucket: `quarantine-${randomUUID()}`,
        processedBucket: `processed-${randomUUID()}`,
        pollIntervalMs: 60_000,
      }),
      { logger: false },
    );

    const processor = app.get(ProcessListingMediaJob);
    const runtime = app.get(MediaProcessingWorkerRuntime);
    const expiryRuntime = app.get(ExpireStaleUploadIntentsRuntime);
    const s3Client = app.get(S3Client);

    expect(processor).toBeInstanceOf(ProcessListingMediaJob);
    expect(runtime.isStarted()).toBe(true);
    expect(expiryRuntime.isStarted()).toBe(true);
    expect(s3Client).toBeInstanceOf(S3Client);

    await app.close();

    expect(runtime.isStopped()).toBe(true);
    expect(expiryRuntime.isStopped()).toBe(true);
    expect(app.get(DataSource).isInitialized).toBe(false);
  });

  it('pages due upload intents by UUID so unresolved early rows do not starve later rows', async () => {
    const ids = [
      '00000000-0000-4000-8000-000000000101',
      '00000000-0000-4000-8000-000000000102',
      '00000000-0000-4000-8000-000000000103',
    ];
    for (const id of ids) await seedUploadIntent(dataSource, 'RECONCILIATION_PENDING', true, id);
    const store = new PostgresStaleUploadIntentExpiryStore(dataSource);

    const firstPage = await store.findDueBatch(2, null);
    const secondPage = await store.findDueBatch(2, firstPage[1]!.intentId);

    expect(firstPage.map(intent => intent.intentId)).toEqual(ids.slice(0, 2));
    expect(secondPage.map(intent => intent.intentId)).toEqual(ids.slice(2));
  });

  it('checks storage before expiry, preserves present/unknown objects, and keeps open reservations', async () => {
    const expiredReservedId = await seedUploadIntent(dataSource, 'RESERVED', true);
    const expiredPendingId = await seedUploadIntent(dataSource, 'RECONCILIATION_PENDING', true);
    const lockedReservedId = await seedUploadIntent(dataSource, 'RESERVED', true);
    const openReservedId = await seedUploadIntent(dataSource, 'RESERVED', false);
    const blocker = dataSource.createQueryRunner();
    await blocker.connect();
    await blocker.startTransaction();
    await blocker.query('SELECT id FROM listing.media_upload_intents WHERE id=$1 FOR NO KEY UPDATE', [lockedReservedId]);
    const s3Send = jest.fn(async (command: HeadObjectCommand) => {
      if (command.input.Key?.includes(expiredReservedId) || command.input.Key?.includes(lockedReservedId)) {
        throw Object.assign(new Error('not found'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
      }
      return { VersionId: 'source-version-fixture', DeleteMarker: false };
    });
    const moduleRef = await Test.createTestingModule({
      imports: [ListingMediaProcessingModule.register({
        enabled: true,
        region: 'ap-southeast-1',
        quarantineBucket: `quarantine-${randomUUID()}`,
        processedBucket: `processed-${randomUUID()}`,
        pollIntervalMs: 100,
      })],
    }).overrideProvider(S3Client).useValue({ send: s3Send, destroy: jest.fn() }).compile();
    const app = moduleRef.createNestApplication();
    app.useLogger(false);
    await app.init();
    expect(app.get(ExpireStaleUploadIntentsRuntime).isStarted()).toBe(true);

    try {
      const deadline = Date.now() + 4_000;
      let expiredCount = 0;
      while (Date.now() < deadline) {
        const rows = await dataSource.query(`SELECT id,state FROM listing.media_upload_intents
          WHERE id = ANY($1::uuid[])`, [[expiredReservedId, expiredPendingId, lockedReservedId, openReservedId]]) as
          Array<{ id: string; state: string }>;
        expiredCount = rows.filter(row => row.state === 'EXPIRED').length;
        if (expiredCount === 1) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }

      const states = await dataSource.query(`SELECT id,state FROM listing.media_upload_intents
        WHERE id = ANY($1::uuid[]) ORDER BY id`, [[expiredReservedId, expiredPendingId, lockedReservedId, openReservedId]]) as
        Array<{ id: string; state: string }>;
      expect(s3Send).toHaveBeenCalled();
      expect({ expiredCount, states, s3Calls: s3Send.mock.calls.length }).toMatchObject({ expiredCount: 1 });
      expect(s3Send.mock.calls.every(([command]) => command instanceof HeadObjectCommand)).toBe(true);
      expect(s3Send.mock.calls.every(([command]) => (command as HeadObjectCommand).input.VersionId === undefined)).toBe(true);
      expect(states.find(row => row.id === lockedReservedId)?.state).toBe('RESERVED');

      await blocker.commitTransaction();
      await blocker.release();
      const unlockDeadline = Date.now() + 4_000;
      while (Date.now() < unlockDeadline) {
        const [row] = await dataSource.query('SELECT state FROM listing.media_upload_intents WHERE id=$1',
          [lockedReservedId]) as Array<{ state: string }>;
        if (row?.state === 'EXPIRED') break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect(states).toEqual(expect.arrayContaining([
        { id: expiredReservedId, state: 'EXPIRED' },
        { id: expiredPendingId, state: 'RECONCILIATION_PENDING' },
        { id: lockedReservedId, state: 'RESERVED' },
        { id: openReservedId, state: 'RESERVED' },
      ]));
      const [unlocked] = await dataSource.query('SELECT state FROM listing.media_upload_intents WHERE id=$1',
        [lockedReservedId]) as Array<{ state: string }>;
      expect(unlocked.state).toBe('EXPIRED');
    } finally {
      await app.close();
      if (!blocker.isReleased) {
        if (blocker.isTransactionActive) await blocker.rollbackTransaction();
        await blocker.release();
      }
    }
  }, 15_000);

  it('emits the structured unknown-evidence event consumed by the reconciliation alarm', async () => {
    const intentId = await seedUploadIntent(dataSource, 'RESERVED', true);
    const warningLines: string[] = [];
    const loggerSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation((message) => {
      if (typeof message === 'string') warningLines.push(message);
    });
    const s3Send = jest.fn(async (command: HeadObjectCommand) => {
      if (!(command instanceof HeadObjectCommand)) throw new Error('Expected production expiry to issue HeadObject.');
      throw Object.assign(new Error('forbidden'), { $metadata: { httpStatusCode: 403 } });
    });
    const moduleRef = await Test.createTestingModule({
      imports: [ListingMediaProcessingModule.register({
        enabled: true,
        region: 'ap-southeast-1',
        quarantineBucket: `quarantine-${randomUUID()}`,
        processedBucket: `processed-${randomUUID()}`,
        pollIntervalMs: 100,
      })],
    }).overrideProvider(S3Client).useValue({ send: s3Send, destroy: jest.fn() }).compile();
    const app = moduleRef.createNestApplication();
    app.useLogger(false);
    try {
      await app.init();
      const deadline = Date.now() + 3_000;
      while (warningLines.length === 0 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }

      const warning = warningLines.map(line => {
        try { return JSON.parse(line) as Record<string, unknown>; } catch { return null; }
      }).find(value => value?.event === 'listing.upload_intent_expiry.evidence_pending');
      expect(warning).toMatchObject({ level: 'warn', event: 'listing.upload_intent_expiry.evidence_pending' });
      expect(Number.isSafeInteger(warning?.pendingCount)).toBe(true);
      expect(Number(warning?.pendingCount)).toBeGreaterThan(0);
      expect(Number.isSafeInteger(warning?.unknownCount)).toBe(true);
      expect(Number(warning?.unknownCount)).toBeGreaterThan(0);
      expect(Number.isSafeInteger(warning?.deferredCount)).toBe(true);
      expect(Array.isArray(warning?.deferredErrorTypes)).toBe(true);
      expect(s3Send).toHaveBeenCalledWith(expect.any(HeadObjectCommand));
      expect(await dataSource.query('SELECT state FROM listing.media_upload_intents WHERE id=$1', [intentId]))
        .toEqual([{ state: 'RECONCILIATION_PENDING' }]);
    } finally {
      await app.close();
      loggerSpy.mockRestore();
    }
  }, 10_000);

});

async function seedUploadIntent(
  dataSource: DataSource,
  state: 'RESERVED' | 'RECONCILIATION_PENDING',
  expired: boolean,
  intentId: string = randomUUID(),
): Promise<string> {
  const ownerId = randomUUID();
  const sellerId = randomUUID();
  const listingId = randomUUID();
  const manifestId = randomUUID();
  const createdAt = expired ? "statement_timestamp() - interval '26 hours'" : 'statement_timestamp()';
  const expiresAt = expired ? "statement_timestamp() - interval '25 hours 45 minutes'" : "statement_timestamp() + interval '15 minutes'";
  await dataSource.transaction(async manager => {
    await manager.query('INSERT INTO identity.users(id) VALUES($1)', [ownerId]);
    await manager.query(`INSERT INTO seller.seller_profiles(id,user_id,current_profile_version,status)
      VALUES($1,$2,1,'APPROVED')`, [sellerId, ownerId]);
    await manager.query(`INSERT INTO seller.seller_profile_versions(seller_id,version,fake_display_name,fake_description)
      VALUES($1,1,'Fixture seller','Fixture seller description')`, [sellerId]);
    await manager.query(`INSERT INTO listing.listings(id,seller_id,seller_user_id,current_version,status)
      VALUES($1,$2,$3,1,'DRAFT')`, [listingId, sellerId, ownerId]);
    await manager.query(`INSERT INTO listing.listing_versions
      (listing_id,version,title,description,category_code,condition_code)
      VALUES($1,1,'Fixture listing','Fixture listing description','electronics','used-good')`, [listingId]);
    await manager.query(`INSERT INTO listing.media_manifests(id,listing_id,listing_version,owner_user_id)
      VALUES($1,$2,1,$3)`, [manifestId, listingId, ownerId]);
    await manager.query(`INSERT INTO listing.media_upload_intents
      (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
       quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,
       created_at,expires_at,updated_at)
      VALUES($1,$2,$3,1,$4,1,'test-quarantine',$5,1,'image/png',$6,$7,${createdAt},${expiresAt},clock_timestamp())`,
    [intentId, ownerId, listingId, manifestId, `uploads/${intentId}`, 'a'.repeat(64), state]);
  });
  return intentId;
}
