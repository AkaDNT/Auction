import { randomBytes, randomUUID, sign, generateKeyPairSync } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { DataSource } from 'typeorm';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { createDisposableTestDatabase } from '../../../packages/backend/test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../packages/backend/src/infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../packages/backend/src/infrastructure/database/unit-of-work';
import { LocalTokenCipher } from '../../../packages/backend/src/modules/identity/infrastructure/crypto/local-token-cipher';
import { CreateUserSession } from '../../../packages/backend/src/modules/identity/infrastructure/database/create-user-session';
import { InternalAppModule } from './internal-app.module';
import { PostgresUploadReceiptRecorder } from '../../../packages/backend/src/modules/listing/infrastructure/database/postgres-upload-receipt-recorder';
import { FinalizeListingMediaProcessing } from '../../../packages/backend/src/modules/listing/application/finalize-listing-media-processing';
import { PostgresMediaProcessingJobFinalizer } from '../../../packages/backend/src/modules/listing/infrastructure/database/postgres-media-processing-job-finalizer';

function expectPayloadMatchesEventSchema(filename: string, payload: Record<string, unknown>): void {
  const schema = JSON.parse(readFileSync(join(__dirname, '../../../packages/contracts/events', filename), 'utf8')) as {
    type: string; additionalProperties: boolean; required: string[];
    properties: Record<string, { type?: string; format?: string; pattern?: string; const?: unknown }>;
  };
  expect(schema.type).toBe('object');
  expect(schema.additionalProperties).toBe(false);
  expect(Object.keys(payload).sort()).toEqual([...schema.required].sort());
  expect(Object.keys(schema.properties).sort()).toEqual(Object.keys(payload).sort());
  for (const [key, definition] of Object.entries(schema.properties)) {
    const value = payload[key];
    if (definition.type === 'string') expect(typeof value).toBe('string');
    if (definition.type === 'boolean') expect(typeof value).toBe('boolean');
    if (definition.format === 'uuid') expect(value).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/i));
    if (definition.pattern) expect(value).toEqual(expect.stringMatching(new RegExp(definition.pattern)));
    if (Object.hasOwn(definition, 'const')) expect(value).toBe(definition.const);
  }
}

describe('Seller listings production HTTP composition', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  let provider: Server;
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const issuer = 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture';
  const subject = 'seller-listings-signed-provider-fixture';
  let providerBase = '';
  let refreshRequests = 0;
  let previous: Record<string, string | undefined>;

  function jwt(claims: Record<string, unknown>): string {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'seller-listings-fixture' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ iss: issuer, sub: subject,
      exp: Math.floor(Date.now() / 1000) + 3600, ...claims })).toString('base64url');
    const input = `${header}.${payload}`;
    return `${input}.${sign('RSA-SHA256', Buffer.from(input), keys.privateKey).toString('base64url')}`;
  }

  async function waitForBlockedSessions(expected: number, queryFragment = 'media_upload_intents'): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const [row] = await db.query(`SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock'
          AND pid<>pg_backend_pid() AND query ILIKE $1`, [`%${queryFragment}%`]) as Array<{ count: number }>;
      if (row?.count >= expected) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const activity = await db.query(`SELECT pid,wait_event_type,wait_event,pg_blocking_pids(pid) AS blockers,
        left(query,180) AS query FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()`);
    throw new Error(`Timed out waiting for ${expected} PostgreSQL lock waiter(s): ${JSON.stringify(activity)}`);
  }

  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
    provider = createServer((incoming, response) => {
      response.setHeader('content-type', 'application/json');
      if (incoming.url === '/jwks') {
        response.end(JSON.stringify({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }),
          kid: 'seller-listings-fixture', alg: 'RS256', use: 'sig' }] }));
        return;
      }
      refreshRequests += 1;
      response.writeHead(500).end('{}');
    });
    await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
    providerBase = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    if (provider) await new Promise<void>(resolve => provider.close(() => resolve()));
    if (dispose) await dispose();
  });

  it('authenticates a signed provider session, creates a draft, and reads it through production Nest wiring', async () => {
    const serviceCredential = randomBytes(32).toString('base64url');
    const localKey = randomBytes(32);
    const csrf = randomBytes(32).toString('base64url');
    const userId = randomUUID();
    const sellerId = randomUUID();
    const reviewerId = randomUUID();
    const now = new Date();
    const idToken = jwt({ token_use: 'id', aud: 'fixture-client', email_verified: true,
      'cognito:username': 'fixture-seller' });
    const accessToken = jwt({ token_use: 'access', client_id: 'fixture-client', scope: 'openid email' });
    const values = { DATABASE_URL: (db.options as { url: string }).url,
      INTERNAL_SERVICE_CREDENTIAL: serviceCredential, IDENTITY_MODE: 'local',
      IDENTITY_LOCAL_KEY: localKey.toString('base64'), COGNITO_ISSUER: issuer,
      COGNITO_CLIENT_ID: 'fixture-client', COGNITO_JWKS_URI: `${providerBase}/jwks`,
      COGNITO_TOKEN_ENDPOINT: `${providerBase}/oauth2/token`,
      COGNITO_REDIRECT_URI: 'http://localhost:3000/api/auth/callback',
      AWS_REGION: 'ap-southeast-1', AWS_ACCESS_KEY_ID: 'INTEGRATION_TEMPORARY_KEY',
      AWS_SECRET_ACCESS_KEY: 'integration-secret-not-a-real-credential',
      AWS_SESSION_TOKEN: 'integration-session-token-not-a-real-credential',
      AWS_CREDENTIAL_EXPIRATION: new Date(Date.now() + 30 * 60_000).toISOString(),
      LISTING_QUARANTINE_BUCKET: 'listing-quarantine-integration',
      MEDIA_PROCESSED_BUCKET: 'listing-processed-integration' };
    previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
    Object.assign(process.env, values);

    try {
      await db.query('INSERT INTO identity.users(id,email_verified,account_status) VALUES($1,true,\'ACTIVE\'),($2,true,\'ACTIVE\')',
        [userId, reviewerId]);
      await db.query('INSERT INTO identity.user_identities(id,user_id,provider,provider_subject) VALUES($1,$2,$3,$4)',
        [randomUUID(), userId, issuer, subject]);
      await new TypeOrmUnitOfWork(db).execute(async manager => {
        await manager.query(`INSERT INTO seller.seller_profiles(id,user_id,current_profile_version,status)
          VALUES($1,$2,1,'APPROVED')`, [sellerId, userId]);
        await manager.query(`INSERT INTO seller.seller_profile_versions(seller_id,version,fake_display_name,fake_description)
          VALUES($1,1,'Fixture seller','Fixture seller description')`, [sellerId]);
        await manager.query(`INSERT INTO seller.seller_verifications(id,seller_id,profile_version,subject_user_id,reviewer_id,decision,reason)
          VALUES($1,$2,1,$3,$4,'APPROVED','Fixture approval')`, [randomUUID(), sellerId, userId, reviewerId]);
      });
      const cipher = new LocalTokenCipher(new Map([[1, localKey]]), 1, 'local');
      const credential = await new CreateUserSession(new TypeOrmUnitOfWork(db), cipher).execute(userId,
        Buffer.from(JSON.stringify({ schemaVersion: 1, provider: issuer, subject, accessToken, idToken,
          refreshToken: 'synthetic-refresh-token' })), new Date(now.getTime() + 3600000),
        new Date(now.getTime() + 3600000), undefined, csrf);

      const module = await Test.createTestingModule({ imports: [InternalAppModule] }).compile();
      const app = module.createNestApplication();
      try {
        await app.init();
        const createResponse = await request(app.getHttpServer()).post('/internal/seller/listings/create')
          .set('x-internal-service-credential', serviceCredential)
          .send({ credential, csrfToken: csrf, origin: 'http://localhost:3000', idempotencyKey: randomUUID(),
            command: { title: 'Test listing ðŸ“±', description: 'A sufficiently long fixture description',
              categoryCode: 'electronics', conditionCode: 'used-good' } })
          .expect(201).expect('Cache-Control', 'no-store');
        expect(createResponse.body).toEqual({ listingId: expect.any(String), status: 'DRAFT', version: '1' });
        expect(refreshRequests).toBe(0);
        expect(await db.query(`SELECT l.seller_user_id,l.status,v.title FROM listing.listings l
          JOIN listing.listing_versions v ON v.listing_id=l.id AND v.version=l.current_version WHERE l.id=$1`,
        [createResponse.body.listingId])).toEqual([{ seller_user_id: userId, status: 'DRAFT', title: 'Test listing ðŸ“±' }]);
        const emptyUploadStatuses = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${createResponse.body.listingId}/uploads/read`)
          .set('x-internal-service-credential', serviceCredential).send({ credential })
          .expect(200).expect('Cache-Control', 'no-store');
        expect(emptyUploadStatuses.body).toEqual({ listingId: createResponse.body.listingId,
          version: '1', manifestRevision: '1', uploads: [] });

        const [{ id: manifestId }]: Array<{ id: string }> = await db.query(`SELECT id FROM listing.media_manifests
          WHERE listing_id=$1 AND listing_version=1 AND is_current`, [createResponse.body.listingId]);

        const uploadBody = { credential, csrfToken: csrf, origin: 'http://localhost:3000',
          idempotencyKey: randomUUID(), command: { expectedVersion: '1', expectedManifestRevision: '1',
            sizeBytes: 4, contentType: 'image/png', sha256: 'a'.repeat(64) } };
        const uploadResponse = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${createResponse.body.listingId}/uploads`)
          .set('x-internal-service-credential', serviceCredential)
          .send(uploadBody)
          .expect(201).expect('Cache-Control', 'no-store');
        expect(uploadResponse.body).toMatchObject({
          intentId: expect.any(String),
          expiresAt: expect.any(String),
          capability: {
            url: expect.stringMatching(/^https:\/\/listing-quarantine-integration\.s3\.ap-southeast-1\.amazonaws\.com\//),
            method: 'PUT',
            headers: {
              'content-type': 'image/png',
              'if-none-match': '*',
              'x-amz-checksum-sha256': Buffer.from('a'.repeat(64), 'hex').toString('base64'),
            },
            expiresAt: expect.any(String),
          },
        });
        const signedUploadUrl = new URL(uploadResponse.body.capability.url);
        expect(signedUploadUrl.searchParams.get('X-Amz-Credential')).toContain('INTEGRATION_TEMPORARY_KEY');
        expect(signedUploadUrl.searchParams.get('X-Amz-Security-Token'))
          .toBe('integration-session-token-not-a-real-credential');
        expect(signedUploadUrl.searchParams.get('X-Amz-Expires')).toBe('300');
        expect(decodeURIComponent(signedUploadUrl.searchParams.get('X-Amz-SignedHeaders') ?? ''))
          .toContain('x-amz-checksum-sha256');
        const replayResponse = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${createResponse.body.listingId}/uploads`)
          .set('x-internal-service-credential', serviceCredential)
          .send(uploadBody)
          .expect(201).expect('Cache-Control', 'no-store');
        expect(replayResponse.body.intentId).toBe(uploadResponse.body.intentId);
        expect(replayResponse.body.capability).toMatchObject({ method: 'PUT', url: expect.any(String) });
        expect(await db.query(`SELECT count(*)::int AS count FROM listing.media_upload_intents WHERE listing_id=$1`,
          [createResponse.body.listingId])).toEqual([{ count: 1 }]);

        const uploadStatusResponse = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${createResponse.body.listingId}/uploads/read`)
          .set('x-internal-service-credential', serviceCredential)
          .send({ credential })
          .expect(200).expect('Cache-Control', 'no-store');
        expect(uploadStatusResponse.body).toEqual({
          listingId: createResponse.body.listingId,
          version: '1',
          manifestRevision: '1',
          uploads: [{
            intentId: uploadResponse.body.intentId,
            state: 'UPLOAD_PENDING',
            expiresAt: uploadResponse.body.expiresAt,
            assetId: null,
            position: null,
          }],
        });
        expect(JSON.stringify(uploadStatusResponse.body)).not.toContain('quarantine');
        expect(JSON.stringify(uploadStatusResponse.body)).not.toContain('capability');

        const intentId = randomUUID();
        const assetId = randomUUID();
        await db.query(`INSERT INTO listing.media_upload_intents
          (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
           quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,expires_at,
           source_version_id,source_sha256,storage_completed_at,admitted_at,processing_deadline)
          VALUES($1,$2,$3,1,$4,1,'fixture-quarantine',$5,4,'image/png',$6,'ADMITTED',
           clock_timestamp()+interval '10 minutes',$7,$6,clock_timestamp(),clock_timestamp(),clock_timestamp()+interval '1 hour')`,
        [intentId, userId, createResponse.body.listingId, manifestId, `fixture/${intentId}`, 'a'.repeat(64),
          `version-${intentId}`]);
        await db.query(`INSERT INTO listing.media_assets
          (id,upload_intent_id,owner_user_id,listing_id,source_bucket,source_key,source_version_id,
           source_sha256,original_bytes,detected_content_type,width,height,processor_version,state)
          VALUES($1,$2,$3,$4,'fixture-quarantine',$5,$6,$7,4,'image/png',2,2,'fixture-processor','READY')`,
        [assetId, intentId, userId, createResponse.body.listingId, `fixture/${intentId}`, `version-${intentId}`, 'a'.repeat(64)]);
        await db.query(`INSERT INTO listing.media_asset_variants
          (id,asset_id,variant,object_bucket,object_key,object_version_id,sha256,size_bytes,width,height)
          VALUES($1,$2,'THUMBNAIL',$3,$4,$5,$6,4,2,2),
                ($7,$2,'DETAIL',$3,$8,$9,$6,4,2,2)`,
        [randomUUID(), assetId, 'listing-processed-integration', `processed/${assetId}/thumbnail.webp`,
          `thumbnail-version-${assetId}`, 'a'.repeat(64), randomUUID(), `processed/${assetId}/detail.webp`,
          `detail-version-${assetId}`]);
        const readyJobId = randomUUID();
        await db.query(`INSERT INTO listing.media_processing_jobs
          (id,intent_id,asset_id,source_bucket,source_key,source_version_id,source_sha256,
           storage_completed_at,processing_deadline,state,attempts,fencing_token)
          VALUES($1,$2,$3,'fixture-quarantine',$4,$5,$6,clock_timestamp(),
           clock_timestamp()+interval '1 hour','SUCCEEDED',1,1)`,
        [readyJobId, intentId, assetId, `fixture/${intentId}`, `version-${intentId}`, 'a'.repeat(64)]);

        const processingIntentId = randomUUID();
        const processingAssetId = randomUUID();
        await db.query(`INSERT INTO listing.media_upload_intents
          (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
           quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,expires_at,
           source_version_id,source_sha256,storage_completed_at,admitted_at,processing_deadline)
          VALUES($1,$2,$3,1,$4,1,'fixture-quarantine',$5,4,'image/png',$6,'ADMITTED',
           clock_timestamp()+interval '10 minutes',$7,$6,clock_timestamp(),clock_timestamp(),clock_timestamp()+interval '1 hour')`,
        [processingIntentId, userId, createResponse.body.listingId, manifestId,
          `fixture/${processingIntentId}`, 'b'.repeat(64), `version-${processingIntentId}`]);
        await db.query(`INSERT INTO listing.media_assets
          (id,upload_intent_id,owner_user_id,listing_id,source_bucket,source_key,source_version_id,
           source_sha256,original_bytes,state)
          VALUES($1,$2,$3,$4,'fixture-quarantine',$5,$6,$7,4,'PROCESSING')`,
        [processingAssetId, processingIntentId, userId, createResponse.body.listingId,
          `fixture/${processingIntentId}`, `version-${processingIntentId}`, 'b'.repeat(64)]);
        await db.query(`INSERT INTO listing.media_processing_jobs
          (id,intent_id,asset_id,source_bucket,source_key,source_version_id,source_sha256,
           storage_completed_at,processing_deadline,state,attempts,fencing_token)
          VALUES($1,$2,$3,'fixture-quarantine',$4,$5,$6,clock_timestamp(),
           clock_timestamp()+interval '1 hour','PENDING',0,0)`,
        [randomUUID(), processingIntentId, processingAssetId, `fixture/${processingIntentId}`,
          `version-${processingIntentId}`, 'b'.repeat(64)]);

        const mediaResponse = await request(app.getHttpServer())
          .put(`/internal/seller/listings/${createResponse.body.listingId}/media`)
          .set('x-internal-service-credential', serviceCredential)
          .send({ credential, csrfToken: csrf, origin: 'http://localhost:3000', idempotencyKey: randomUUID(),
            command: { expectedVersion: '1', expectedManifestRevision: '1', assetIds: [assetId] } })
          .expect(200).expect('Cache-Control', 'no-store');
        expect(mediaResponse.body).toEqual({ listingId: createResponse.body.listingId, version: '1',
          manifestRevision: '2', assetIds: [assetId] });
        expect(await db.query(`SELECT i.asset_id,i.position,m.revision::text AS revision
          FROM listing.media_manifests m JOIN listing.media_manifest_items i ON i.manifest_id=m.id
          WHERE m.id=$1 ORDER BY i.position`, [manifestId]))
          .toEqual([{ asset_id: assetId, position: 0, revision: '2' }]);

        const readyUploadStatuses = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${createResponse.body.listingId}/uploads/read`)
          .set('x-internal-service-credential', serviceCredential)
          .send({ credential })
          .expect(200).expect('Cache-Control', 'no-store');
        expect(readyUploadStatuses.body).toEqual({
          listingId: createResponse.body.listingId,
          version: '1',
          manifestRevision: '2',
          uploads: expect.arrayContaining([
            { intentId: uploadResponse.body.intentId, state: 'UPLOAD_PENDING',
              expiresAt: uploadResponse.body.expiresAt, assetId: null, position: null },
            { intentId, state: 'READY', expiresAt: expect.any(String), assetId, position: 0 },
            { intentId: processingIntentId, state: 'PROCESSING', expiresAt: expect.any(String),
              assetId: processingAssetId, position: null },
          ]),
        });
        expect(readyUploadStatuses.body.uploads).toHaveLength(3);

        const processingStatus = readyUploadStatuses.body.uploads.find(
          (upload: { intentId: string }) => upload.intentId === processingIntentId);
        expect(processingStatus).toMatchObject({ state: 'PROCESSING', assetId: processingAssetId, position: null });

        await db.query(`UPDATE listing.media_upload_intents SET state='RECONCILIATION_PENDING',
          event_received_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1`,
        [uploadResponse.body.intentId]);
        const reconcilingStatus = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${createResponse.body.listingId}/uploads/read`)
          .set('x-internal-service-credential', serviceCredential).send({ credential }).expect(200);
        expect(reconcilingStatus.body.uploads.find(
          (upload: { intentId: string }) => upload.intentId === uploadResponse.body.intentId).state)
          .toBe('VERIFYING_UPLOAD');
        await db.query(`UPDATE listing.media_upload_intents SET state='EXPIRED',created_at=clock_timestamp()-interval '10 minutes',
          expires_at=clock_timestamp()-interval '5 minutes',updated_at=clock_timestamp() WHERE id=$1`,
        [uploadResponse.body.intentId]);
        const expiredStatus = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${createResponse.body.listingId}/uploads/read`)
          .set('x-internal-service-credential', serviceCredential).send({ credential }).expect(200);
        expect(expiredStatus.body.uploads.find(
          (upload: { intentId: string }) => upload.intentId === uploadResponse.body.intentId).state).toBe('EXPIRED');
        await db.query(`UPDATE listing.media_upload_intents SET state='REJECTED',updated_at=clock_timestamp() WHERE id=$1`,
          [uploadResponse.body.intentId]);
        const rejectedStatus = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${createResponse.body.listingId}/uploads/read`)
          .set('x-internal-service-credential', serviceCredential).send({ credential }).expect(200);
        expect(rejectedStatus.body.uploads.find(
          (upload: { intentId: string }) => upload.intentId === uploadResponse.body.intentId).state).toBe('FAILED');

        const privateMediaRead = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${createResponse.body.listingId}/media/read`)
          .set('x-internal-service-credential', serviceCredential)
          .send({ credential })
          .expect(200).expect('Cache-Control', 'no-store');
        expect(privateMediaRead.body).toMatchObject({
          listingId: createResponse.body.listingId,
          version: '1',
          manifestRevision: '2',
          items: [{ assetId, position: 0, variants: {
            thumbnail: { url: expect.stringContaining('X-Amz-Expires=60'), expiresAt: expect.any(String) },
            detail: { url: expect.stringContaining('X-Amz-Expires=60'), expiresAt: expect.any(String) },
          } }],
        });
        expect(privateMediaRead.body.items[0].variants.thumbnail.url)
          .toContain(`versionId=thumbnail-version-${assetId}`);
        expect(privateMediaRead.body.items[0].variants.detail.url)
          .toContain(`versionId=detail-version-${assetId}`);

        await db.query(`UPDATE listing.media_upload_intents SET state='REJECTED',source_version_id=NULL,
          source_sha256=NULL,storage_completed_at=NULL,admitted_at=NULL,processing_deadline=NULL,
          updated_at=clock_timestamp()
          WHERE id=$1`, [processingIntentId]);
        await db.query(`UPDATE listing.media_processing_jobs SET state='TERMINAL_FAILURE',
          terminal_reason='Fixture processing ended before moderation',updated_at=clock_timestamp()
          WHERE asset_id=$1`, [processingAssetId]);
        await db.query(`UPDATE listing.media_manifests SET state='SUBMITTED',submitted_at=clock_timestamp()
          WHERE id=$1`, [manifestId]);
        await db.query(`INSERT INTO moderation.listing_reviews
          (id,listing_id,listing_version,subject_user_id,reviewer_id,decision,reason)
          VALUES($1,$2,1,$3,$4,'REJECTED','Fixture rejection')`,
        [randomUUID(), createResponse.body.listingId, userId, reviewerId]);
        await db.query(`UPDATE listing.listings SET status='REJECTED' WHERE id=$1`, [createResponse.body.listingId]);

        const otherSellerId = randomUUID();
        const otherListingId = randomUUID();
        await new TypeOrmUnitOfWork(db).execute(async manager => {
          await manager.query(`INSERT INTO seller.seller_profiles(id,user_id,current_profile_version,status)
            VALUES($1,$2,1,'APPROVED')`, [otherSellerId, reviewerId]);
          await manager.query(`INSERT INTO seller.seller_profile_versions
            (seller_id,version,fake_display_name,fake_description) VALUES($1,1,'Other fixture seller','Other seller description')`,
          [otherSellerId]);
          await manager.query(`INSERT INTO listing.listings(id,seller_id,seller_user_id,current_version,status)
            VALUES($1,$2,$3,1,'DRAFT')`, [otherListingId, otherSellerId, reviewerId]);
          await manager.query(`INSERT INTO listing.listing_versions
            (listing_id,version,title,description,category_code,condition_code)
            VALUES($1,1,'Other listing','A sufficiently long other listing description','electronics','used-good')`,
          [otherListingId]);
          await manager.query(`INSERT INTO listing.media_manifests(id,listing_id,listing_version,owner_user_id)
            VALUES($1,$2,1,$3)`, [randomUUID(), otherListingId, reviewerId]);
        });
        await request(app.getHttpServer())
          .post(`/internal/seller/listings/${otherListingId}/media/read`)
          .set('x-internal-service-credential', serviceCredential)
          .send({ credential })
          .expect(404);
        await request(app.getHttpServer())
          .post(`/internal/seller/listings/${otherListingId}/uploads/read`)
          .set('x-internal-service-credential', serviceCredential)
          .send({ credential })
          .expect(404);

        const editResponse = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${createResponse.body.listingId}/edit`)
          .set('x-internal-service-credential', serviceCredential)
          .send({ credential, csrfToken: csrf, origin: 'http://localhost:3000', idempotencyKey: randomUUID(),
            command: { expectedVersion: '1', expectedManifestRevision: '2', title: 'Updated listing ðŸ“±',
              description: 'A sufficiently long updated fixture description',
              categoryCode: 'electronics', conditionCode: 'used-fair' } })
          .expect(200).expect('Cache-Control', 'no-store');
        expect(editResponse.body).toEqual({ listingId: createResponse.body.listingId, status: 'DRAFT',
          version: '2', currentContentVersion: '2' });
        expect(await db.query(`SELECT l.status,l.version::text,l.current_version::text,
            old_manifest.state AS old_manifest_state,old_manifest.is_current AS old_manifest_current,
            old_review.decision AS old_review_decision,old_review.reason AS old_review_reason,
            current_manifest.state AS current_manifest_state,current_manifest.is_current AS current_manifest_current
          FROM listing.listings l
          JOIN listing.media_manifests old_manifest ON old_manifest.listing_id=l.id AND old_manifest.listing_version=1
          JOIN moderation.listing_reviews old_review ON old_review.listing_id=l.id AND old_review.listing_version=1
          JOIN listing.media_manifests current_manifest ON current_manifest.listing_id=l.id
            AND current_manifest.listing_version=l.current_version
          WHERE l.id=$1`, [createResponse.body.listingId])).toEqual([{
          status: 'DRAFT', version: '2', current_version: '2', old_manifest_state: 'SUBMITTED',
          old_manifest_current: false, old_review_decision: 'REJECTED', old_review_reason: 'Fixture rejection',
          current_manifest_state: 'DRAFT', current_manifest_current: true,
        }]);

        const readResponse = await request(app.getHttpServer()).post('/internal/seller/listings/read')
          .set('x-internal-service-credential', serviceCredential).send({ credential, limit: 20 })
          .expect(200).expect('Cache-Control', 'no-store');
        expect(readResponse.body).toEqual({ items: [expect.objectContaining({ listingId: createResponse.body.listingId,
          title: 'Updated listing ðŸ“±', status: 'DRAFT', version: '2', currentContentVersion: '2' })], nextCursor: null });

        const cancelableUpload = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${createResponse.body.listingId}/uploads`)
          .set('x-internal-service-credential', serviceCredential)
          .send({ credential, csrfToken: csrf, origin: 'http://localhost:3000', idempotencyKey: randomUUID(),
            command: { expectedVersion: '2', expectedManifestRevision: '1', sizeBytes: 4,
              contentType: 'image/png', sha256: 'c'.repeat(64) } })
          .expect(201);
        const receiptRecorder = new PostgresUploadReceiptRecorder(db);
        const lateReceiptCandidate = await receiptRecorder.findCandidate(
          'listing-quarantine-integration', `quarantine/${userId}/${createResponse.body.listingId}/${cancelableUpload.body.intentId}`);
        expect(lateReceiptCandidate).not.toBeNull();
        const cancelCommand = { credential, csrfToken: csrf, origin: 'http://localhost:3000',
          idempotencyKey: randomUUID(), command: {} };
        expect(await db.query(`SELECT state,owner_user_id=$2 AS owner_matches FROM listing.media_upload_intents
          WHERE id=$1`, [cancelableUpload.body.intentId, userId]))
          .toEqual([{ state: 'RESERVED', owner_matches: true }]);
        const blocker = db.createQueryRunner();
        await blocker.connect();
        await blocker.startTransaction();
        let blockerReleased = false;
        try {
          await blocker.query('SELECT id FROM listing.media_upload_intents WHERE id=$1 FOR NO KEY UPDATE',
            [cancelableUpload.body.intentId]);
          const cancelRequestPromise = request(app.getHttpServer())
            .post(`/internal/seller/listings/${createResponse.body.listingId}/uploads/${cancelableUpload.body.intentId}/cancel`)
            .set('x-internal-service-credential', serviceCredential).send(cancelCommand).then(response => response);
          await waitForBlockedSessions(1);
          const lateReceiptPromise = receiptRecorder.record({
            candidate: lateReceiptCandidate!,
            receipt: { bucket: 'listing-quarantine-integration',
              key: `quarantine/${userId}/${createResponse.body.listingId}/${cancelableUpload.body.intentId}`,
              versionId: 'late-upload-version',
              eventTime: new Date(Date.parse(lateReceiptCandidate!.expiresAt) - 1000).toISOString() },
            verification: 'VERIFIED',
          });
          await waitForBlockedSessions(2);
          await blocker.commitTransaction();
          blockerReleased = true;
          const [cancelResponse, lateReceiptResult] = await Promise.all([cancelRequestPromise, lateReceiptPromise]);
          expect(cancelResponse.status).toBe(200);
          expect(lateReceiptResult).toBe('IGNORED');
        } finally {
          if (!blockerReleased && blocker.isTransactionActive) await blocker.rollbackTransaction();
          await blocker.release();
        }
        const cancelResponse = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${createResponse.body.listingId}/uploads/${cancelableUpload.body.intentId}/cancel`)
          .set('x-internal-service-credential', serviceCredential).send(cancelCommand)
          .expect(200);
        expect(cancelResponse.status).toBe(200);
        expect(cancelResponse.headers['cache-control']).toBe('no-store');
        expect(cancelResponse.body).toEqual({ listingId: createResponse.body.listingId,
          intentId: cancelableUpload.body.intentId, state: 'CANCELLED' });
        expect(await db.query(`SELECT state,cancelled_at IS NOT NULL AS cancelled,
            reconciliation_until > expires_at AS capability_expiry_grace
          FROM listing.media_upload_intents WHERE id=$1`, [cancelableUpload.body.intentId]))
          .toEqual([{ state: 'CANCELLED', cancelled: true, capability_expiry_grace: true }]);
        const cancelReplay = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${createResponse.body.listingId}/uploads/${cancelableUpload.body.intentId}/cancel`)
          .set('x-internal-service-credential', serviceCredential).send(cancelCommand)
          .expect(200);
        expect(cancelReplay.body).toEqual(cancelResponse.body);
        expect(await db.query(`SELECT count(*)::int AS count FROM integration.command_idempotency
          WHERE actor_id=$1 AND operation='listing.media.cancel-upload' AND idempotency_key=$2`,
        [userId, cancelCommand.idempotencyKey]))
          .toEqual([{ count: 1 }]);
        expect(await db.query(`SELECT
            (SELECT count(*)::int FROM listing.media_assets WHERE upload_intent_id=$1) AS assets,
            (SELECT count(*)::int FROM listing.media_processing_jobs WHERE intent_id=$1) AS jobs`,
        [cancelableUpload.body.intentId])).toEqual([{ assets: 0, jobs: 0 }]);

        const receiptWinsUpload = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${createResponse.body.listingId}/uploads`)
          .set('x-internal-service-credential', serviceCredential)
          .send({ credential, csrfToken: csrf, origin: 'http://localhost:3000', idempotencyKey: randomUUID(),
            command: { expectedVersion: '2', expectedManifestRevision: '1', sizeBytes: 4,
              contentType: 'image/png', sha256: 'd'.repeat(64) } }).expect(201);
        const receiptWinsCandidate = await receiptRecorder.findCandidate('listing-quarantine-integration',
          `quarantine/${userId}/${createResponse.body.listingId}/${receiptWinsUpload.body.intentId}`);
        expect(receiptWinsCandidate).not.toBeNull();
        const secondBlocker = db.createQueryRunner();
        await secondBlocker.connect();
        await secondBlocker.startTransaction();
        let secondBlockerReleased = false;
        try {
          await secondBlocker.query('SELECT id FROM listing.media_upload_intents WHERE id=$1 FOR NO KEY UPDATE',
            [receiptWinsUpload.body.intentId]);
          const receiptFirstPromise = receiptRecorder.record({
            candidate: receiptWinsCandidate!,
            receipt: { bucket: 'listing-quarantine-integration',
              key: `quarantine/${userId}/${createResponse.body.listingId}/${receiptWinsUpload.body.intentId}`,
              versionId: 'admitted-upload-version',
              eventTime: new Date(Date.parse(receiptWinsCandidate!.expiresAt) - 1000).toISOString() },
            verification: 'VERIFIED',
          });
          await waitForBlockedSessions(1);
          const cancelAfterReceiptPromise = request(app.getHttpServer())
            .post(`/internal/seller/listings/${createResponse.body.listingId}/uploads/${receiptWinsUpload.body.intentId}/cancel`)
            .set('x-internal-service-credential', serviceCredential)
            .send({ credential, csrfToken: csrf, origin: 'http://localhost:3000',
              idempotencyKey: randomUUID(), command: {} }).then(response => response);
          await waitForBlockedSessions(2);
          await secondBlocker.commitTransaction();
          secondBlockerReleased = true;
          const [receiptFirstResult, cancelAfterReceipt] = await Promise.all([receiptFirstPromise, cancelAfterReceiptPromise]);
          expect(receiptFirstResult).toBe('ADMITTED');
          expect(cancelAfterReceipt.status).toBe(409);
        } finally {
          if (!secondBlockerReleased && secondBlocker.isTransactionActive) await secondBlocker.rollbackTransaction();
          await secondBlocker.release();
        }
        expect(await db.query(`SELECT i.state,
            (SELECT count(*)::int FROM listing.media_assets a WHERE a.upload_intent_id=i.id) AS assets,
            (SELECT count(*)::int FROM listing.media_processing_jobs j WHERE j.intent_id=i.id) AS jobs
          FROM listing.media_upload_intents i WHERE i.id=$1`, [receiptWinsUpload.body.intentId]))
          .toEqual([{ state: 'ADMITTED', assets: 1, jobs: 1 }]);

        const submitListing = await request(app.getHttpServer()).post('/internal/seller/listings/create')
          .set('x-internal-service-credential', serviceCredential)
          .send({ credential, csrfToken: csrf, origin: 'http://localhost:3000', idempotencyKey: randomUUID(),
            command: { title: 'Submission fixture', description: 'A sufficiently long submission fixture description',
              categoryCode: 'electronics', conditionCode: 'used-good' } })
          .expect(201);
        const [submitManifest] = await db.query(`SELECT id FROM listing.media_manifests
          WHERE listing_id=$1 AND listing_version=1 AND is_current=true`, [submitListing.body.listingId]) as
          Array<{ id: string }>;
        const submitIntentId = randomUUID();
        const submitAssetId = randomUUID();
        const submitSha256 = 'e'.repeat(64);
        await db.query(`INSERT INTO listing.media_upload_intents
          (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
           quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,expires_at,
           source_version_id,source_sha256,storage_completed_at,admitted_at,processing_deadline)
          VALUES($1,$2,$3,1,$4,1,'fixture-quarantine',$5,4,'image/png',$6,'ADMITTED',
           clock_timestamp()+interval '10 minutes',$7,$6,clock_timestamp(),clock_timestamp(),clock_timestamp()+interval '1 hour')`,
        [submitIntentId, userId, submitListing.body.listingId, submitManifest!.id,
          `fixture/${submitIntentId}`, submitSha256, `version-${submitIntentId}`]);
        await db.query(`INSERT INTO listing.media_assets
          (id,upload_intent_id,owner_user_id,listing_id,source_bucket,source_key,source_version_id,
           source_sha256,original_bytes,detected_content_type,width,height,processor_version,state)
          VALUES($1,$2,$3,$4,'fixture-quarantine',$5,$6,$7,4,'image/png',2,2,'fixture-processor','READY')`,
        [submitAssetId, submitIntentId, userId, submitListing.body.listingId,
          `fixture/${submitIntentId}`, `version-${submitIntentId}`, submitSha256]);
        await db.query(`INSERT INTO listing.media_manifest_items
          (id,manifest_id,listing_id,listing_version,owner_user_id,asset_id,position)
          VALUES($1,$2,$3,1,$4,$5,0)`,
        [randomUUID(), submitManifest!.id, submitListing.body.listingId, userId, submitAssetId]);
        expect(await db.query(`SELECT l.status,l.version::text,l.current_version::text,
            v.submitted_at IS NULL AS version_not_submitted,m.revision::text AS manifest_revision,
            m.state AS manifest_state,m.is_current,
            (SELECT count(*)::int FROM listing.media_manifest_items i WHERE i.manifest_id=m.id) AS item_count,
            (SELECT count(*)::int FROM listing.media_manifest_items i JOIN listing.media_assets a ON a.id=i.asset_id
              WHERE i.manifest_id=m.id AND a.state<>'READY') AS non_ready_count,
            (SELECT count(*)::int FROM listing.media_upload_intents i WHERE i.manifest_id=m.id AND (
              i.state IN ('RESERVED','RECONCILIATION_PENDING') OR
              (i.state='ADMITTED' AND i.processing_deadline>clock_timestamp() AND EXISTS (
                SELECT 1 FROM listing.media_assets a WHERE a.upload_intent_id=i.id AND a.state IN ('PENDING','PROCESSING')
              )))) AS active_intents
          FROM listing.listings l
          JOIN listing.listing_versions v ON v.listing_id=l.id AND v.version=l.current_version
          JOIN listing.media_manifests m ON m.listing_id=l.id AND m.listing_version=l.current_version AND m.is_current
          WHERE l.id=$1`, [submitListing.body.listingId])).toEqual([{
          status: 'DRAFT', version: '1', current_version: '1', version_not_submitted: true,
          manifest_revision: '1', manifest_state: 'DRAFT', is_current: true,
          item_count: 1, non_ready_count: 0, active_intents: 0,
        }]);

        const firstSubmitCommand = { credential, csrfToken: csrf, origin: 'http://localhost:3000',
          idempotencyKey: randomUUID(), command: { expectedVersion: '1', expectedManifestRevision: '1' } };
        const firstSubmit = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${submitListing.body.listingId}/submit`)
          .set('x-internal-service-credential', serviceCredential).send(firstSubmitCommand)
          .expect(200).expect('Cache-Control', 'no-store');
        expect(firstSubmit.body).toEqual({ listingId: submitListing.body.listingId, status: 'PENDING_REVIEW',
          version: '2', currentContentVersion: '1' });
        const firstSubmitReplay = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${submitListing.body.listingId}/submit`)
          .set('x-internal-service-credential', serviceCredential).send(firstSubmitCommand).expect(200);
        expect(firstSubmitReplay.body).toEqual(firstSubmit.body);
        const priorVersionActiveIntentId = randomUUID();
        await db.query(`INSERT INTO listing.media_upload_intents
          (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
           quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,expires_at)
          VALUES($1,$2,$3,1,$4,1,'fixture-quarantine',$5,4,'image/png',$6,'RESERVED',
           clock_timestamp()+interval '10 minutes')`,
        [priorVersionActiveIntentId, userId, submitListing.body.listingId, submitManifest!.id,
          `fixture/${priorVersionActiveIntentId}`, 'f'.repeat(64)]);
        await request(app.getHttpServer())
          .post(`/internal/seller/listings/${submitListing.body.listingId}/submit`)
          .set('x-internal-service-credential', serviceCredential)
          .send({ ...firstSubmitCommand, command: { expectedVersion: '2', expectedManifestRevision: '1' } })
          .expect(409);

        await db.query(`INSERT INTO moderation.listing_reviews
          (id,listing_id,listing_version,subject_user_id,reviewer_id,decision,reason)
          VALUES($1,$2,1,$3,$4,'REJECTED','Fixture rejection before resubmission')`,
        [randomUUID(), submitListing.body.listingId, userId, reviewerId]);
        await db.query(`UPDATE listing.listings SET status='REJECTED' WHERE id=$1`, [submitListing.body.listingId]);
        const patchResubmissionCommand = { credential, csrfToken: csrf, origin: 'http://localhost:3000',
          idempotencyKey: randomUUID(), command: { expectedVersion: '2', expectedManifestRevision: '1',
            title: 'Resubmitted fixture',
            description: 'A sufficiently long resubmitted fixture description',
            categoryCode: 'electronics', conditionCode: 'used-fair' } };
        const resubmittedDraft = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${submitListing.body.listingId}/edit`)
          .set('x-internal-service-credential', serviceCredential)
          .send(patchResubmissionCommand)
          .expect(200);
        expect(resubmittedDraft.body).toEqual({ listingId: submitListing.body.listingId, status: 'DRAFT',
          version: '3', currentContentVersion: '2' });
        const staleVersionSubmitCommand = { credential, csrfToken: csrf, origin: 'http://localhost:3000',
          idempotencyKey: randomUUID(), command: { expectedVersion: '2', expectedManifestRevision: '1' } };
        await request(app.getHttpServer())
          .post(`/internal/seller/listings/${submitListing.body.listingId}/submit`)
          .set('x-internal-service-credential', serviceCredential).send(staleVersionSubmitCommand).expect(409);
        const staleManifestSubmitCommand = { credential, csrfToken: csrf, origin: 'http://localhost:3000',
          idempotencyKey: randomUUID(), command: { expectedVersion: '3', expectedManifestRevision: '2' } };
        await request(app.getHttpServer())
          .post(`/internal/seller/listings/${submitListing.body.listingId}/submit`)
          .set('x-internal-service-credential', serviceCredential).send(staleManifestSubmitCommand).expect(409);
        expect(await db.query(`SELECT l.status,l.version::text,l.current_version::text,
            v.submitted_at IS NULL AS not_submitted,m.state,m.revision::text
          FROM listing.listings l
          JOIN listing.listing_versions v ON v.listing_id=l.id AND v.version=l.current_version
          JOIN listing.media_manifests m ON m.listing_id=l.id AND m.listing_version=l.current_version AND m.is_current
          WHERE l.id=$1`, [submitListing.body.listingId])).toEqual([{
          status: 'DRAFT', version: '3', current_version: '2', not_submitted: true, state: 'DRAFT', revision: '1',
        }]);
        const secondSubmitCommand = { credential, csrfToken: csrf, origin: 'http://localhost:3000',
          idempotencyKey: randomUUID(), command: { expectedVersion: '3', expectedManifestRevision: '1' } };
        const secondSubmit = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${submitListing.body.listingId}/submit`)
          .set('x-internal-service-credential', serviceCredential).send(secondSubmitCommand)
          .expect(200).expect('Cache-Control', 'no-store');
        expect(secondSubmit.body).toEqual({ listingId: submitListing.body.listingId, status: 'PENDING_REVIEW',
          version: '4', currentContentVersion: '2' });
        const secondSubmitReplay = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${submitListing.body.listingId}/submit`)
          .set('x-internal-service-credential', serviceCredential).send(secondSubmitCommand).expect(200);
        expect(secondSubmitReplay.body).toEqual(secondSubmit.body);
        const patchReplayAfterSubmission = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${submitListing.body.listingId}/edit`)
          .set('x-internal-service-credential', serviceCredential).send(patchResubmissionCommand).expect(200);
        expect(patchReplayAfterSubmission.body).toEqual(resubmittedDraft.body);
        expect(await db.query(`SELECT l.status,l.version::text,l.current_version::text,
            first_version.submitted_at IS NOT NULL AS first_version_submitted,
            first_manifest.state AS first_manifest_state,first_manifest.is_current AS first_manifest_current,
            second_version.submitted_at IS NOT NULL AS second_version_submitted,
            second_manifest.state AS second_manifest_state,second_manifest.is_current AS second_manifest_current,
            first_review.decision AS first_review_decision,first_review.reason AS first_review_reason
          FROM listing.listings l
          JOIN listing.listing_versions first_version ON first_version.listing_id=l.id AND first_version.version=1
          JOIN listing.media_manifests first_manifest ON first_manifest.listing_id=l.id
            AND first_manifest.listing_version=1
          JOIN listing.listing_versions second_version ON second_version.listing_id=l.id AND second_version.version=2
          JOIN listing.media_manifests second_manifest ON second_manifest.listing_id=l.id
            AND second_manifest.listing_version=2
          JOIN moderation.listing_reviews first_review ON first_review.listing_id=l.id
            AND first_review.listing_version=1
          WHERE l.id=$1`, [submitListing.body.listingId])).toEqual([{
          status: 'PENDING_REVIEW', version: '4', current_version: '2', first_version_submitted: true,
          first_manifest_state: 'SUBMITTED', first_manifest_current: false,
          second_version_submitted: true, second_manifest_state: 'SUBMITTED', second_manifest_current: true,
          first_review_decision: 'REJECTED', first_review_reason: 'Fixture rejection before resubmission',
        }]);
        expect(await db.query(`SELECT version::text,title,description,submitted_at IS NOT NULL AS submitted
          FROM listing.listing_versions WHERE listing_id=$1 ORDER BY version`,
        [submitListing.body.listingId])).toEqual([
          { version: '1', title: 'Submission fixture',
            description: 'A sufficiently long submission fixture description', submitted: true },
          { version: '2', title: 'Resubmitted fixture',
            description: 'A sufficiently long resubmitted fixture description', submitted: true },
        ]);
        expect(await db.query(`SELECT listing_version::text,position,asset_id FROM listing.media_manifest_items
          WHERE listing_id=$1 ORDER BY listing_version,position`, [submitListing.body.listingId]))
          .toEqual([
            { listing_version: '1', position: 0, asset_id: submitAssetId },
            { listing_version: '2', position: 0, asset_id: submitAssetId },
          ]);
        expect(await db.query(`SELECT i.state,m.is_current FROM listing.media_upload_intents i
          JOIN listing.media_manifests m ON m.id=i.manifest_id WHERE i.id=$1`,
        [priorVersionActiveIntentId])).toEqual([{ state: 'RESERVED', is_current: false }]);

        const emptySubmission = await request(app.getHttpServer()).post('/internal/seller/listings/create')
          .set('x-internal-service-credential', serviceCredential)
          .send({ credential, csrfToken: csrf, origin: 'http://localhost:3000', idempotencyKey: randomUUID(),
            command: { title: 'No media fixture', description: 'A sufficiently long listing without media',
              categoryCode: 'electronics', conditionCode: 'used-good' } }).expect(201);
        const emptySubmitCommand = { credential, csrfToken: csrf, origin: 'http://localhost:3000',
          idempotencyKey: randomUUID(), command: { expectedVersion: '1', expectedManifestRevision: '1' } };
        await request(app.getHttpServer())
          .post(`/internal/seller/listings/${emptySubmission.body.listingId}/submit`)
          .set('x-internal-service-credential', serviceCredential).send(emptySubmitCommand).expect(409);
        expect(await db.query(`SELECT l.status,l.version::text,v.submitted_at IS NULL AS not_submitted,
            m.state,m.revision::text FROM listing.listings l
          JOIN listing.listing_versions v ON v.listing_id=l.id AND v.version=l.current_version
          JOIN listing.media_manifests m ON m.listing_id=l.id AND m.listing_version=l.current_version AND m.is_current
          WHERE l.id=$1`, [emptySubmission.body.listingId])).toEqual([{
          status: 'DRAFT', version: '1', not_submitted: true, state: 'DRAFT', revision: '1',
        }]);
        expect(await db.query(`SELECT
            (SELECT count(*)::int FROM integration.audit_logs WHERE resource_id=$1 AND action='listing.submitted') AS audits,
            (SELECT count(*)::int FROM integration.outbox_events WHERE aggregate_id=$1
              AND event_type='listing.submitted.v1') AS events,
            (SELECT count(*)::int FROM integration.command_idempotency WHERE idempotency_key=$2) AS commands`,
        [emptySubmission.body.listingId, emptySubmitCommand.idempotencyKey]))
          .toEqual([{ audits: 0, events: 0, commands: 0 }]);

        const activeIntentSubmission = await request(app.getHttpServer()).post('/internal/seller/listings/create')
          .set('x-internal-service-credential', serviceCredential)
          .send({ credential, csrfToken: csrf, origin: 'http://localhost:3000', idempotencyKey: randomUUID(),
            command: { title: 'Active upload fixture', description: 'A sufficiently long active upload fixture',
              categoryCode: 'electronics', conditionCode: 'used-good' } }).expect(201);
        const [activeIntentManifest] = await db.query(`SELECT id FROM listing.media_manifests
          WHERE listing_id=$1 AND listing_version=1 AND is_current`, [activeIntentSubmission.body.listingId]) as Array<{ id: string }>;
        const activeIntentId = randomUUID();
        const activeIntentAssetId = randomUUID();
        await db.query(`INSERT INTO listing.media_upload_intents
          (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
           quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,expires_at)
          VALUES($1,$2,$3,1,$4,1,'fixture-quarantine',$5,4,'image/png',$6,'RESERVED',
           clock_timestamp()+interval '10 minutes')`,
        [activeIntentId, userId, activeIntentSubmission.body.listingId, activeIntentManifest!.id,
          `fixture/${activeIntentId}`, 'a'.repeat(64)]);
        await db.query(`INSERT INTO listing.media_assets
          (id,upload_intent_id,owner_user_id,listing_id,source_bucket,source_key,source_version_id,
           source_sha256,original_bytes,detected_content_type,width,height,processor_version,state)
          VALUES($1,$2,$3,$4,'fixture-quarantine',$5,$6,$7,4,'image/png',2,2,'fixture-processor','READY')`,
        [activeIntentAssetId, activeIntentId, userId, activeIntentSubmission.body.listingId,
          `fixture/${activeIntentId}`, `version-${activeIntentId}`, 'a'.repeat(64)]);
        await db.query(`INSERT INTO listing.media_manifest_items
          (id,manifest_id,listing_id,listing_version,owner_user_id,asset_id,position)
          VALUES($1,$2,$3,1,$4,$5,0)`,
        [randomUUID(), activeIntentManifest!.id, activeIntentSubmission.body.listingId, userId, activeIntentAssetId]);
        const activeIntentSubmitCommand = { credential, csrfToken: csrf, origin: 'http://localhost:3000',
          idempotencyKey: randomUUID(), command: { expectedVersion: '1', expectedManifestRevision: '1' } };
        await request(app.getHttpServer())
          .post(`/internal/seller/listings/${activeIntentSubmission.body.listingId}/submit`)
          .set('x-internal-service-credential', serviceCredential).send(activeIntentSubmitCommand).expect(409);
        expect(await db.query(`SELECT l.status,l.version::text,v.submitted_at IS NULL AS not_submitted,
            m.state,m.revision::text,i.state AS intent_state,a.state AS asset_state FROM listing.listings l
          JOIN listing.listing_versions v ON v.listing_id=l.id AND v.version=l.current_version
          JOIN listing.media_manifests m ON m.listing_id=l.id AND m.listing_version=l.current_version AND m.is_current
          JOIN listing.media_upload_intents i ON i.manifest_id=m.id
          JOIN listing.media_assets a ON a.upload_intent_id=i.id
          WHERE l.id=$1`, [activeIntentSubmission.body.listingId])).toEqual([{
          status: 'DRAFT', version: '1', not_submitted: true, state: 'DRAFT', revision: '1',
          intent_state: 'RESERVED', asset_state: 'READY',
        }]);
        expect(await db.query(`SELECT
            (SELECT count(*)::int FROM integration.audit_logs WHERE resource_id=$1 AND action='listing.submitted') AS audits,
            (SELECT count(*)::int FROM integration.outbox_events WHERE aggregate_id=$1
              AND event_type='listing.submitted.v1') AS events,
            (SELECT count(*)::int FROM integration.command_idempotency WHERE idempotency_key=$2) AS commands`,
        [activeIntentSubmission.body.listingId, activeIntentSubmitCommand.idempotencyKey]))
          .toEqual([{ audits: 0, events: 0, commands: 0 }]);

        const rollbackSubmission = await request(app.getHttpServer()).post('/internal/seller/listings/create')
          .set('x-internal-service-credential', serviceCredential)
          .send({ credential, csrfToken: csrf, origin: 'http://localhost:3000', idempotencyKey: randomUUID(),
            command: { title: 'Rollback submit fixture', description: 'A sufficiently long rollback fixture',
              categoryCode: 'electronics', conditionCode: 'used-good' } }).expect(201);
        const [rollbackManifest] = await db.query(`SELECT id FROM listing.media_manifests
          WHERE listing_id=$1 AND listing_version=1 AND is_current`, [rollbackSubmission.body.listingId]) as Array<{ id: string }>;
        const rollbackIntentId = randomUUID();
        const rollbackAssetId = randomUUID();
        const rollbackSha256 = 'b'.repeat(64);
        await db.query(`INSERT INTO listing.media_upload_intents
          (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
           quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,expires_at,
           source_version_id,source_sha256,storage_completed_at,admitted_at,processing_deadline)
          VALUES($1,$2,$3,1,$4,1,'fixture-quarantine',$5,4,'image/png',$6,'ADMITTED',
           clock_timestamp()+interval '10 minutes',$7,$6,clock_timestamp(),clock_timestamp(),
           clock_timestamp()+interval '1 hour')`,
        [rollbackIntentId, userId, rollbackSubmission.body.listingId, rollbackManifest!.id,
          `fixture/${rollbackIntentId}`, rollbackSha256, `version-${rollbackIntentId}`]);
        await db.query(`INSERT INTO listing.media_assets
          (id,upload_intent_id,owner_user_id,listing_id,source_bucket,source_key,source_version_id,
           source_sha256,original_bytes,detected_content_type,width,height,processor_version,state)
          VALUES($1,$2,$3,$4,'fixture-quarantine',$5,$6,$7,4,'image/png',2,2,'fixture-processor','READY')`,
        [rollbackAssetId, rollbackIntentId, userId, rollbackSubmission.body.listingId,
          `fixture/${rollbackIntentId}`, `version-${rollbackIntentId}`, rollbackSha256]);
        await db.query(`INSERT INTO listing.media_manifest_items
          (id,manifest_id,listing_id,listing_version,owner_user_id,asset_id,position)
          VALUES($1,$2,$3,1,$4,$5,0)`,
        [randomUUID(), rollbackManifest!.id, rollbackSubmission.body.listingId, userId, rollbackAssetId]);
        await db.query(`CREATE FUNCTION public.reject_listing_submit_outbox() RETURNS trigger
          LANGUAGE plpgsql AS $$ BEGIN
            IF NEW.event_type='listing.submitted.v1' THEN RAISE EXCEPTION 'test outbox failure'; END IF;
            RETURN NEW;
          END $$`);
        await db.query(`CREATE TRIGGER reject_listing_submit_outbox BEFORE INSERT ON integration.outbox_events
          FOR EACH ROW EXECUTE FUNCTION public.reject_listing_submit_outbox()`);
        const rollbackSubmitCommand = { credential, csrfToken: csrf, origin: 'http://localhost:3000',
          idempotencyKey: randomUUID(), command: { expectedVersion: '1', expectedManifestRevision: '1' } };
        try {
          await request(app.getHttpServer())
            .post(`/internal/seller/listings/${rollbackSubmission.body.listingId}/submit`)
            .set('x-internal-service-credential', serviceCredential).send(rollbackSubmitCommand).expect(500);
        } finally {
          await db.query('DROP TRIGGER reject_listing_submit_outbox ON integration.outbox_events');
          await db.query('DROP FUNCTION public.reject_listing_submit_outbox()');
        }
        expect(await db.query(`SELECT l.status,l.version::text,v.submitted_at IS NULL AS not_submitted,
            m.state,m.revision::text FROM listing.listings l
          JOIN listing.listing_versions v ON v.listing_id=l.id AND v.version=l.current_version
          JOIN listing.media_manifests m ON m.listing_id=l.id AND m.listing_version=l.current_version AND m.is_current
          WHERE l.id=$1`, [rollbackSubmission.body.listingId])).toEqual([{
          status: 'DRAFT', version: '1', not_submitted: true, state: 'DRAFT', revision: '1',
        }]);
        expect(await db.query(`SELECT
            (SELECT count(*)::int FROM integration.audit_logs WHERE resource_id=$1 AND action='listing.submitted') AS audits,
            (SELECT count(*)::int FROM integration.outbox_events WHERE aggregate_id=$1
              AND event_type='listing.submitted.v1') AS events,
            (SELECT count(*)::int FROM integration.command_idempotency WHERE idempotency_key=$2) AS commands`,
        [rollbackSubmission.body.listingId, rollbackSubmitCommand.idempotencyKey]))
          .toEqual([{ audits: 0, events: 0, commands: 0 }]);
        const retryAfterRollback = await request(app.getHttpServer())
          .post(`/internal/seller/listings/${rollbackSubmission.body.listingId}/submit`)
          .set('x-internal-service-credential', serviceCredential).send(rollbackSubmitCommand).expect(200);
        expect(retryAfterRollback.body).toEqual({ listingId: rollbackSubmission.body.listingId,
          status: 'PENDING_REVIEW', version: '2', currentContentVersion: '1' });
        const submittedEvents = await db.query(`SELECT event_type,aggregate_version::text,payload FROM integration.outbox_events
          WHERE aggregate_id=$1 AND event_type='listing.submitted.v1' ORDER BY aggregate_version`,
        [submitListing.body.listingId]);
        expect(submittedEvents).toEqual([
          { event_type: 'listing.submitted.v1', aggregate_version: '2', payload: expect.objectContaining({
            listingId: submitListing.body.listingId, listingVersion: '1', manifestId: submitManifest!.id,
            manifestRevision: '1' }) },
          { event_type: 'listing.submitted.v1', aggregate_version: '4', payload: expect.objectContaining({
            listingId: submitListing.body.listingId, listingVersion: '2', manifestRevision: '1' }) },
        ]);
        for (const event of submittedEvents) {
          expectPayloadMatchesEventSchema('listing-submitted.v1.schema.json', event.payload);
        }
        expect(await db.query(`SELECT count(*)::int AS count FROM integration.audit_logs
          WHERE resource_id=$1 AND action='listing.submitted'`, [submitListing.body.listingId]))
          .toEqual([{ count: 2 }]);

        const waitForListingRaceWaiter = async (blockers: number[], exclude = 0): Promise<number> => {
          const deadline = Date.now() + 1000;
          do {
            const [row] = await db.query(`SELECT pid FROM pg_stat_activity WHERE pid<>$2
              AND pg_blocking_pids(pid) && $1::int[]`, [blockers, exclude]) as Array<{ pid: number }>;
            if (row) return row.pid;
            await new Promise(resolve => setTimeout(resolve, 10));
          } while (Date.now() < deadline);
          throw new Error('Expected listing race lock dependency was not observed.');
        };
        for (const { edit, submitFirst } of [
          { edit: false, submitFirst: true }, { edit: false, submitFirst: false },
          { edit: true, submitFirst: true }, { edit: true, submitFirst: false },
        ]) {
          const raceListing = await request(app.getHttpServer()).post('/internal/seller/listings/create')
            .set('x-internal-service-credential', serviceCredential)
            .send({ credential, csrfToken: csrf, origin: 'http://localhost:3000', idempotencyKey: randomUUID(),
              command: { title: 'Manifest race fixture',
                description: 'A sufficiently long manifest race fixture description',
                categoryCode: 'electronics', conditionCode: 'used-good' } }).expect(201);
          const [raceManifest] = await db.query(`SELECT id FROM listing.media_manifests
            WHERE listing_id=$1 AND listing_version=1 AND is_current`, [raceListing.body.listingId]) as Array<{ id: string }>;
          const raceAssetIds = [randomUUID(), randomUUID()];
          for (const [position, raceAssetId] of raceAssetIds.entries()) {
            const raceIntentId = randomUUID();
            const raceSha256 = `${position + 1}`.repeat(64);
            await db.query(`INSERT INTO listing.media_upload_intents
              (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
               quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,expires_at,
               source_version_id,source_sha256,storage_completed_at,admitted_at,processing_deadline)
              VALUES($1,$2,$3,1,$4,1,'fixture-quarantine',$5,4,'image/png',$6,'ADMITTED',
               clock_timestamp()+interval '10 minutes',$7,$6,clock_timestamp(),clock_timestamp(),clock_timestamp()+interval '1 hour')`,
            [raceIntentId, userId, raceListing.body.listingId, raceManifest!.id,
              `fixture/${raceIntentId}`, raceSha256, `version-${raceIntentId}`]);
            await db.query(`INSERT INTO listing.media_assets
              (id,upload_intent_id,owner_user_id,listing_id,source_bucket,source_key,source_version_id,
               source_sha256,original_bytes,detected_content_type,width,height,processor_version,state)
              VALUES($1,$2,$3,$4,'fixture-quarantine',$5,$6,$7,4,'image/png',2,2,'fixture-processor','READY')`,
            [raceAssetId, raceIntentId, userId, raceListing.body.listingId,
              `fixture/${raceIntentId}`, `version-${raceIntentId}`, raceSha256]);
            await db.query(`INSERT INTO listing.media_manifest_items
              (id,manifest_id,listing_id,listing_version,owner_user_id,asset_id,position)
              VALUES($1,$2,$3,1,$4,$5,$6)`,
            [randomUUID(), raceManifest!.id, raceListing.body.listingId, userId, raceAssetId, position]);
          }

          const raceBlocker = db.createQueryRunner();
          await raceBlocker.connect();
          await raceBlocker.startTransaction();
          let raceBlockerReleased = false;
          const [{ pid }] = await raceBlocker.query('SELECT pg_backend_pid() AS pid') as Array<{ pid: number }>;
          let submitRaceStatus: number | undefined;
          let reorderRaceStatus: number | undefined;
          try {
            await raceBlocker.query('SELECT id FROM listing.listings WHERE id=$1 FOR NO KEY UPDATE',
              [raceListing.body.listingId]);
            const envelope = { credential, csrfToken: csrf, origin: 'http://localhost:3000' };
            const fence = { expectedVersion: '1', expectedManifestRevision: '1' };
            const path = `/internal/seller/listings/${raceListing.body.listingId}`;
            const submit = () => request(app.getHttpServer()).post(`${path}/submit`)
              .set('x-internal-service-credential', serviceCredential)
              .send({ ...envelope, idempotencyKey: randomUUID(), command: fence }).then(response => response);
            const mutate = () => (edit ? request(app.getHttpServer()).post(`${path}/edit`)
              : request(app.getHttpServer()).put(`${path}/media`))
              .set('x-internal-service-credential', serviceCredential)
              .send({ ...envelope, idempotencyKey: randomUUID(), command: edit
                ? { ...fence, title: 'Edited by competing request', description: 'An edited listing description for the fixture',
                  categoryCode: 'electronics', conditionCode: 'used-good' }
                : { ...fence, assetIds: [...raceAssetIds].reverse() } }).then(response => response);
            const first = submitFirst ? submit() : mutate();
            const firstPid = await waitForListingRaceWaiter([pid]);
            const second = submitFirst ? mutate() : submit();
            await waitForListingRaceWaiter([pid, firstPid], firstPid);
            await raceBlocker.commitTransaction();
            raceBlockerReleased = true;
            const [firstResult, secondResult] = await Promise.all([first, second]);
            submitRaceStatus = (submitFirst ? firstResult : secondResult).status;
            reorderRaceStatus = (submitFirst ? secondResult : firstResult).status;
          } finally {
            if (!raceBlockerReleased && raceBlocker.isTransactionActive) await raceBlocker.rollbackTransaction();
            await raceBlocker.release();
          }

          expect([submitRaceStatus, reorderRaceStatus]).toEqual(submitFirst ? [200, 409] : [409, 200]);
          const [raceState] = await db.query(`SELECT l.status,m.state,m.revision::text AS revision,
              v.submitted_at IS NOT NULL AS submitted
            FROM listing.listings l
            JOIN listing.listing_versions v ON v.listing_id=l.id AND v.version=l.current_version
            JOIN listing.media_manifests m ON m.listing_id=l.id AND m.listing_version=l.current_version AND m.is_current
            WHERE l.id=$1`, [raceListing.body.listingId]) as Array<{
            status: string; state: string; revision: string; submitted: boolean;
          }>;
          const [raceManifestItems] = [await db.query(`SELECT asset_id FROM listing.media_manifest_items
            WHERE manifest_id=(SELECT id FROM listing.media_manifests WHERE listing_id=$1 AND is_current) ORDER BY position`, [raceListing.body.listingId]) as Array<{ asset_id: string }>];
          if (submitRaceStatus === 200) {
            expect(reorderRaceStatus).toBe(409);
            expect(raceState).toEqual({ status: 'PENDING_REVIEW', state: 'SUBMITTED', revision: '1', submitted: true });
            expect(raceManifestItems.map(({ asset_id }) => asset_id)).toEqual(raceAssetIds);
          } else {
            expect(submitRaceStatus).toBe(409);
            expect(raceState).toEqual({ status: 'DRAFT', state: 'DRAFT', revision: edit ? '1' : '2', submitted: false });
            expect(raceManifestItems.map(({ asset_id }) => asset_id)).toEqual(edit ? raceAssetIds : [...raceAssetIds].reverse());
          }
          expect(await db.query(`SELECT count(*)::int AS count FROM integration.outbox_events
            WHERE aggregate_id=$1 AND event_type='listing.submitted.v1'`, [raceListing.body.listingId]))
            .toEqual([{ count: submitRaceStatus === 200 ? 1 : 0 }]);
        }

        const concurrentSubmitListing = await request(app.getHttpServer()).post('/internal/seller/listings/create')
          .set('x-internal-service-credential', serviceCredential)
          .send({ credential, csrfToken: csrf, origin: 'http://localhost:3000', idempotencyKey: randomUUID(),
            command: { title: 'Concurrent submit fixture',
              description: 'A sufficiently long concurrent submit fixture description',
              categoryCode: 'electronics', conditionCode: 'used-good' } }).expect(201);
        const [concurrentSubmitManifest] = await db.query(`SELECT id FROM listing.media_manifests
          WHERE listing_id=$1 AND listing_version=1 AND is_current`,
        [concurrentSubmitListing.body.listingId]) as Array<{ id: string }>;
        const concurrentSubmitIntentId = randomUUID();
        const concurrentSubmitAssetId = randomUUID();
        const concurrentSubmitSha256 = '9'.repeat(64);
        await db.query(`INSERT INTO listing.media_upload_intents
          (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
           quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,expires_at,
           source_version_id,source_sha256,storage_completed_at,admitted_at,processing_deadline)
          VALUES($1,$2,$3,1,$4,1,'fixture-quarantine',$5,4,'image/png',$6,'ADMITTED',
           clock_timestamp()+interval '10 minutes',$7,$6,clock_timestamp(),clock_timestamp(),clock_timestamp()+interval '1 hour')`,
        [concurrentSubmitIntentId, userId, concurrentSubmitListing.body.listingId, concurrentSubmitManifest!.id,
          `fixture/${concurrentSubmitIntentId}`, concurrentSubmitSha256, `version-${concurrentSubmitIntentId}`]);
        await db.query(`INSERT INTO listing.media_assets
          (id,upload_intent_id,owner_user_id,listing_id,source_bucket,source_key,source_version_id,
           source_sha256,original_bytes,detected_content_type,width,height,processor_version,state)
          VALUES($1,$2,$3,$4,'fixture-quarantine',$5,$6,$7,4,'image/png',2,2,'fixture-processor','READY')`,
        [concurrentSubmitAssetId, concurrentSubmitIntentId, userId, concurrentSubmitListing.body.listingId,
          `fixture/${concurrentSubmitIntentId}`, `version-${concurrentSubmitIntentId}`, concurrentSubmitSha256]);
        await db.query(`INSERT INTO listing.media_manifest_items
          (id,manifest_id,listing_id,listing_version,owner_user_id,asset_id,position)
          VALUES($1,$2,$3,1,$4,$5,0)`,
        [randomUUID(), concurrentSubmitManifest!.id, concurrentSubmitListing.body.listingId,
          userId, concurrentSubmitAssetId]);

        const concurrentSubmitBlocker = db.createQueryRunner();
        await concurrentSubmitBlocker.connect();
        await concurrentSubmitBlocker.startTransaction();
        let concurrentSubmitBlockerReleased = false;
        let concurrentSubmitStatuses: number[] = [];
        try {
          await concurrentSubmitBlocker.query('SELECT id FROM listing.listings WHERE id=$1 FOR NO KEY UPDATE',
            [concurrentSubmitListing.body.listingId]);
          const submitCommands = [randomUUID(), randomUUID()].map(idempotencyKey => request(app.getHttpServer())
            .post(`/internal/seller/listings/${concurrentSubmitListing.body.listingId}/submit`)
            .set('x-internal-service-credential', serviceCredential)
            .send({ credential, csrfToken: csrf, origin: 'http://localhost:3000', idempotencyKey,
              command: { expectedVersion: '1', expectedManifestRevision: '1' } })
            .then(response => response));
          await waitForBlockedSessions(2, 'FROM listing.listings WHERE id=$1 AND seller_user_id=$2 FOR NO KEY UPDATE');
          await concurrentSubmitBlocker.commitTransaction();
          concurrentSubmitBlockerReleased = true;
          concurrentSubmitStatuses = (await Promise.all(submitCommands)).map(response => response.status).sort();
        } finally {
          if (!concurrentSubmitBlockerReleased && concurrentSubmitBlocker.isTransactionActive) {
            await concurrentSubmitBlocker.rollbackTransaction();
          }
          await concurrentSubmitBlocker.release();
        }
        expect(concurrentSubmitStatuses).toEqual([200, 409]);
        expect(await db.query(`SELECT l.status,l.version::text,m.state,v.submitted_at IS NOT NULL AS submitted,
            (SELECT count(*)::int FROM integration.audit_logs a WHERE a.resource_id=l.id
              AND a.action='listing.submitted') AS audits,
            (SELECT count(*)::int FROM integration.outbox_events e WHERE e.aggregate_id=l.id
              AND e.event_type='listing.submitted.v1') AS events
          FROM listing.listings l
          JOIN listing.listing_versions v ON v.listing_id=l.id AND v.version=l.current_version
          JOIN listing.media_manifests m ON m.listing_id=l.id AND m.listing_version=l.current_version AND m.is_current
          WHERE l.id=$1`, [concurrentSubmitListing.body.listingId])).toEqual([{
          status: 'PENDING_REVIEW', version: '2', state: 'SUBMITTED', submitted: true, audits: 1, events: 1,
        }]);

        for (const finalizeFirst of [true, false]) {
          const finalizeRaceListing = await request(app.getHttpServer()).post('/internal/seller/listings/create')
            .set('x-internal-service-credential', serviceCredential)
            .send({ credential, csrfToken: csrf, origin: 'http://localhost:3000', idempotencyKey: randomUUID(),
              command: { title: 'Finalization race fixture',
                description: 'A sufficiently long finalization race fixture description',
                categoryCode: 'electronics', conditionCode: 'used-good' } }).expect(201);
          const [finalizeRaceManifest] = await db.query(`SELECT id FROM listing.media_manifests
            WHERE listing_id=$1 AND listing_version=1 AND is_current`,
          [finalizeRaceListing.body.listingId]) as Array<{ id: string }>;
          const finalizeRaceIntentId = randomUUID();
          const finalizeRaceAssetId = randomUUID();
          const finalizeRaceJobId = randomUUID();
          const finalizeRaceLeaseOwner = randomUUID();
          const finalizeRaceSha256 = '8'.repeat(64);
          await db.query(`INSERT INTO listing.media_upload_intents
            (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
             quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,expires_at,
             source_version_id,source_sha256,storage_completed_at,admitted_at,processing_deadline)
            VALUES($1,$2,$3,1,$4,1,'fixture-quarantine',$5,4,'image/png',$6,'ADMITTED',
             clock_timestamp()+interval '10 minutes',$7,$6,clock_timestamp(),clock_timestamp(),clock_timestamp()+interval '1 hour')`,
          [finalizeRaceIntentId, userId, finalizeRaceListing.body.listingId, finalizeRaceManifest!.id,
            `fixture/${finalizeRaceIntentId}`, finalizeRaceSha256, `version-${finalizeRaceIntentId}`]);
          await db.query(`INSERT INTO listing.media_assets
            (id,upload_intent_id,owner_user_id,listing_id,source_bucket,source_key,source_version_id,
             source_sha256,original_bytes,state)
            VALUES($1,$2,$3,$4,'fixture-quarantine',$5,$6,$7,4,'PROCESSING')`,
          [finalizeRaceAssetId, finalizeRaceIntentId, userId, finalizeRaceListing.body.listingId,
            `fixture/${finalizeRaceIntentId}`, `version-${finalizeRaceIntentId}`, finalizeRaceSha256]);
          await db.query(`INSERT INTO listing.media_processing_jobs
            (id,intent_id,asset_id,source_bucket,source_key,source_version_id,source_sha256,
             storage_completed_at,processing_deadline,state,attempts,lease_owner,lease_until,fencing_token)
            VALUES($1,$2,$3,'fixture-quarantine',$4,$5,$6,clock_timestamp(),clock_timestamp()+interval '1 hour',
              'LEASED',1,$7,clock_timestamp()+interval '5 minutes',1)`,
          [finalizeRaceJobId, finalizeRaceIntentId, finalizeRaceAssetId, `fixture/${finalizeRaceIntentId}`,
            `version-${finalizeRaceIntentId}`, finalizeRaceSha256, finalizeRaceLeaseOwner]);

          const finalizeRaceBlocker = db.createQueryRunner();
          await finalizeRaceBlocker.connect();
          await finalizeRaceBlocker.startTransaction();
          let finalizeRaceBlockerReleased = false;
          const [{ pid }] = await finalizeRaceBlocker.query('SELECT pg_backend_pid() AS pid') as Array<{ pid: number }>;
          let finalizeRaceSubmitStatus: number | undefined;
          let finalizeRaceResult: string | undefined;
          try {
            await finalizeRaceBlocker.query('SELECT id FROM listing.listings WHERE id=$1 FOR NO KEY UPDATE',
              [finalizeRaceListing.body.listingId]);
            const finalize = () => new FinalizeListingMediaProcessing(
              new PostgresMediaProcessingJobFinalizer(db),
            ).execute({
              lease: { id: finalizeRaceJobId, leaseOwner: finalizeRaceLeaseOwner, fencingToken: '1' },
              assetId: finalizeRaceAssetId,
              detectedContentType: 'image/png', width: 2, height: 2, processorVersion: 'race-fixture-v1',
              variants: [
                { name: 'thumbnail', assetId: finalizeRaceAssetId, processorVersion: 'race-fixture-v1',
                  bucket: 'fixture-processed', key: `thumb/${finalizeRaceAssetId}`, versionId: 'thumb-v1',
                  sha256: '7'.repeat(64), sizeBytes: 2, width: 2, height: 2 },
                { name: 'display', assetId: finalizeRaceAssetId, processorVersion: 'race-fixture-v1',
                  bucket: 'fixture-processed', key: `display/${finalizeRaceAssetId}`, versionId: 'display-v1',
                  sha256: '6'.repeat(64), sizeBytes: 2, width: 2, height: 2 },
              ],
            });
            const submit = () => request(app.getHttpServer())
              .post(`/internal/seller/listings/${finalizeRaceListing.body.listingId}/submit`)
              .set('x-internal-service-credential', serviceCredential)
              .send({ credential, csrfToken: csrf, origin: 'http://localhost:3000', idempotencyKey: randomUUID(),
                command: { expectedVersion: '1', expectedManifestRevision: '1' } })
              .then(response => response);
            const first = finalizeFirst ? finalize() : submit();
            const firstPid = await waitForListingRaceWaiter([pid]);
            const second = finalizeFirst ? submit() : finalize();
            await waitForListingRaceWaiter([pid, firstPid], firstPid);
            await finalizeRaceBlocker.commitTransaction();
            finalizeRaceBlockerReleased = true;
            const results = await Promise.all([first, second]);
            const finalized = results[finalizeFirst ? 0 : 1];
            const submitted = results[finalizeFirst ? 1 : 0];
            if (typeof finalized !== 'string' || typeof submitted === 'string') throw new Error('Unexpected race outcome.');
            finalizeRaceResult = finalized;
            finalizeRaceSubmitStatus = submitted.status;
          } finally {
            if (!finalizeRaceBlockerReleased && finalizeRaceBlocker.isTransactionActive) {
              await finalizeRaceBlocker.rollbackTransaction();
            }
            await finalizeRaceBlocker.release();
          }
          expect(finalizeRaceResult).toBe('READY_AND_ATTACHED');
          expect(finalizeRaceSubmitStatus).toBe(409);
          expect(await db.query(`SELECT l.status,m.state,m.revision::text AS revision,
              v.submitted_at IS NOT NULL AS submitted,a.state AS asset_state,
              (SELECT count(*)::int FROM listing.media_manifest_items i WHERE i.manifest_id=m.id
                AND i.asset_id=a.id) AS attached,
              (SELECT count(*)::int FROM listing.media_asset_variants av WHERE av.asset_id=a.id) AS variants
            FROM listing.listings l
            JOIN listing.listing_versions v ON v.listing_id=l.id AND v.version=l.current_version
            JOIN listing.media_manifests m ON m.listing_id=l.id AND m.listing_version=l.current_version AND m.is_current
            JOIN listing.media_assets a ON a.id=$2
            WHERE l.id=$1`, [finalizeRaceListing.body.listingId, finalizeRaceAssetId])).toEqual([{
            status: 'DRAFT', state: 'DRAFT', revision: '2',
            submitted: false, asset_state: 'READY', attached: 1, variants: 2,
          }]);
          const submitAfterFinalization = await request(app.getHttpServer())
            .post(`/internal/seller/listings/${finalizeRaceListing.body.listingId}/submit`)
            .set('x-internal-service-credential', serviceCredential)
            .send({ credential, csrfToken: csrf, origin: 'http://localhost:3000', idempotencyKey: randomUUID(),
              command: { expectedVersion: '1', expectedManifestRevision: '2' } })
            .expect(200);
          expect(submitAfterFinalization.body).toEqual({ listingId: finalizeRaceListing.body.listingId,
            status: 'PENDING_REVIEW', version: '2', currentContentVersion: '1' });
        }
      } finally { await app.close(); }
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  }, 30000);
});
