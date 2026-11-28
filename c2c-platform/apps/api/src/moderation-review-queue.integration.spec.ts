import { randomBytes, randomUUID, sign, generateKeyPairSync } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { DataSource } from 'typeorm';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { createDisposableTestDatabase } from '../../../packages/backend/test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../packages/backend/src/infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../packages/backend/src/infrastructure/database/unit-of-work';
import { LocalTokenCipher } from '../../../packages/backend/src/modules/identity/infrastructure/crypto/local-token-cipher';
import { CreateUserSession } from '../../../packages/backend/src/modules/identity/infrastructure/database/create-user-session';
import { StoreStepUpAttempt } from '../../../packages/backend/src/modules/identity/infrastructure/database/store-step-up-attempt';
import { ConsumeStepUpAttempt } from '../../../packages/backend/src/modules/identity/infrastructure/database/consume-step-up-attempt';
import { ActivatePrivilegedSession } from '../../../packages/backend/src/modules/identity/infrastructure/database/activate-privileged-session';
import { CognitoTokenVerifier } from '../../../packages/backend/src/modules/identity/infrastructure/cognito/cognito-token-verifier';
import { InternalAppModule } from './internal-app.module';
import { AppModule } from './app.module';

const { load } = createRequire(__filename)('js-yaml') as { load(source: string): unknown };
type InternalContract = {
  paths: Record<string, { post?: {
    operationId: string;
    requestBody: { required: boolean; content: { 'application/json': { schema: Record<string, unknown> } } };
    responses: Record<string, {
      headers?: Record<string, { schema?: Record<string, unknown> }>;
      content?: { 'application/json'?: { schema: Record<string, unknown> } };
    }>;
  } }>;
  components: { schemas: Record<string, Record<string, unknown>> };
};

function expectPayloadMatchesEventSchema(filename: string, payload: Record<string, unknown>): void {
  const schema = JSON.parse(readFileSync(join(__dirname, '../../../packages/contracts/events', filename), 'utf8')) as {
    $id: string; type: string; additionalProperties: boolean; required: string[];
    properties: Record<string, { type?: string; format?: string; pattern?: string; enum?: unknown[]; const?: unknown }>;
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
    if (definition.enum) expect(definition.enum).toContain(value);
    if (Object.hasOwn(definition, 'const')) expect(value).toBe(definition.const);
  }
}

describe('Listing review queue production HTTP composition', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  let jwksServer: Server;
  let app: INestApplication;
  let publicApp: INestApplication | undefined;
  let serviceCredential: string;
  let privilegedCredential: string;
  let privilegedCsrf: string;
  let ordinaryCredential: string;
  let ordinaryCsrf: string;
  let adminCredential: string;
  let adminCsrf: string;
  let adminUserId: string;
  let ordinaryUserId: string;
  let previewAssetId: string;
  let reviewSellerUserId: string;
  let reviewSellerProfileId: string;
  let providerBase: string;
  let previousEnvironment: Record<string, string | undefined> = {};
  let userId: string;
  const issuer = 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture';
  const clientId = 'moderation-queue-fixture-client';
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const localKey = randomBytes(32);

  function jwt(claims: Record<string, unknown>): string {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'moderation-queue-fixture' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ iss: issuer, sub: 'moderation-queue-reviewer',
      exp: Math.floor(Date.now() / 1000) + 3600, ...claims })).toString('base64url');
    const value = `${header}.${payload}`;
    return `${value}.${sign('RSA-SHA256', Buffer.from(value), keys.privateKey).toString('base64url')}`;
  }

  async function seedPendingReviewListing(listingId: string, title: string): Promise<void> {
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction('READ COMMITTED');
    try {
      await runner.query(`INSERT INTO listing.listings(id,seller_id,seller_user_id,current_version,status)
        VALUES($1,$2,$3,1,'PENDING_REVIEW')`, [listingId, reviewSellerProfileId, reviewSellerUserId]);
      await runner.query(`INSERT INTO listing.listing_versions
        (listing_id,version,title,description,category_code,condition_code,created_at,submitted_at)
        VALUES($1,1,$2,'Review decision fixture description','electronics','used-good',
          clock_timestamp()-interval '1 minute',clock_timestamp())`,
      [listingId, title]);
      await runner.commitTransaction();
    } catch (error) {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      throw error;
    } finally {
      await runner.release();
    }
  }

  async function seedPublishedListing(listingId: string, sellerId: string, sellerUserId: string): Promise<void> {
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction('READ COMMITTED');
    try {
      await runner.query(`INSERT INTO listing.listings(id,seller_id,seller_user_id,current_version,status)
        VALUES($1,$2,$3,1,'PUBLISHED')`, [listingId, sellerId, sellerUserId]);
      await runner.query(`INSERT INTO listing.listing_versions
        (listing_id,version,title,description,category_code,condition_code)
        VALUES($1,1,'Published suspension fixture','Test listing available for moderation',
          'electronics','used-good')`, [listingId]);
      await runner.commitTransaction();
    } catch (error) {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      throw error;
    } finally {
      await runner.release();
    }
  }

  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
    jwksServer = createServer((incoming, response) => {
      response.setHeader('content-type', 'application/json');
      if (incoming.url !== '/jwks') {
        response.writeHead(404).end('{}');
        return;
      }
      response.end(JSON.stringify({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }),
        kid: 'moderation-queue-fixture', alg: 'RS256', use: 'sig' }] }));
    });
    await new Promise<void>(resolve => jwksServer.listen(0, '127.0.0.1', resolve));
    providerBase = `http://127.0.0.1:${(jwksServer.address() as AddressInfo).port}`;

    const values = {
      DATABASE_URL: (db.options as { url: string }).url,
      INTERNAL_SERVICE_CREDENTIAL: randomBytes(32).toString('base64url'),
      IDENTITY_MODE: 'local',
      IDENTITY_LOCAL_KEY: localKey.toString('base64'),
      COGNITO_ISSUER: issuer,
      COGNITO_CLIENT_ID: clientId,
      COGNITO_JWKS_URI: `${providerBase}/jwks`,
      COGNITO_TOKEN_ENDPOINT: `${providerBase}/oauth2/token`,
      COGNITO_REDIRECT_URI: 'http://localhost:3000/api/auth/callback',
      AWS_REGION: 'ap-southeast-1',
      AWS_ACCESS_KEY_ID: 'INTEGRATION_TEMPORARY_KEY',
      AWS_SECRET_ACCESS_KEY: 'integration-secret-not-a-real-credential',
      AWS_CREDENTIAL_EXPIRATION: new Date(Date.now() + 30 * 60_000).toISOString(),
      LISTING_QUARANTINE_BUCKET: 'listing-quarantine-integration',
      MEDIA_PROCESSED_BUCKET: 'listing-processed-integration',
    };
    previousEnvironment = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
    Object.assign(process.env, values);
    serviceCredential = values.INTERNAL_SERVICE_CREDENTIAL;

    userId = randomUUID();
    const subject = 'moderation-queue-reviewer';
    const nowSeconds = Math.floor(Date.now() / 1000);
    const now = new Date(nowSeconds * 1000);
    const accessExpiresAt = new Date(now.getTime() + 30 * 60_000);
    const refreshExpiresAt = new Date(now.getTime() + 24 * 60 * 60_000);
    const csrf = randomBytes(32).toString('base64url');
    const oldIdToken = jwt({ token_use: 'id', aud: clientId, email_verified: true,
      'cognito:username': 'moderation-queue-reviewer' });
    const oldAccessToken = jwt({ token_use: 'access', client_id: clientId, scope: 'openid email' });
    const tokenBundle = () => Buffer.from(JSON.stringify({ schemaVersion: 1, provider: issuer, subject,
      idToken: oldIdToken, accessToken: oldAccessToken, refreshToken: 'synthetic-refresh-token' }));

    await db.query('INSERT INTO identity.users (id,email_verified,account_status) VALUES ($1,true,\'ACTIVE\')', [userId]);
    await db.query('INSERT INTO identity.user_identities (id,user_id,provider,provider_subject) VALUES ($1,$2,$3,$4)',
      [randomUUID(), userId, issuer, subject]);
    await db.query("INSERT INTO identity.role_grants (user_id,role_code) VALUES ($1,'MODERATOR')", [userId]);

    const uow = new TypeOrmUnitOfWork(db);
    const oldCredential = await new CreateUserSession(uow,
      new LocalTokenCipher(new Map([[1, localKey]]), 1, 'local')).execute(
      userId, tokenBundle(), refreshExpiresAt, accessExpiresAt, undefined, csrf);
    const binding = randomBytes(32).toString('base64url');
    const attempt = await new StoreStepUpAttempt(uow,
      new LocalTokenCipher(new Map([[1, localKey]]), 1, 'local'), 'http://localhost:3000')
      .execute(oldCredential, 'http://localhost:3000', csrf, binding);
    const consumed = await new ConsumeStepUpAttempt(uow).execute(attempt.state, binding, oldCredential);
    if (!consumed) throw new Error('Production step-up attempt fixture was not consumed.');
    const stepUpIdToken = jwt({ token_use: 'id', aud: clientId, email_verified: true,
      nonce: attempt.nonce, amr: ['mfa'], auth_time: nowSeconds,
      'cognito:username': 'moderation-queue-reviewer' });
    const stepUpAccessToken = jwt({ token_use: 'access', client_id: clientId, scope: 'openid email' });
    const verifier = new CognitoTokenVerifier({ issuer, clientId, jwksUri: `${providerBase}/jwks`,
      requiredScopes: ['openid'], deploymentMode: 'local' });
    const verified = await verifier.verifyLocalStepUpPair(stepUpIdToken, stepUpAccessToken, attempt.nonce);
    const activated = await new ActivatePrivilegedSession(uow,
      new LocalTokenCipher(new Map([[1, localKey]]), 1, 'local'), 'local').execute({
      attemptId: consumed.attemptId,
      originalSessionId: consumed.sessionId,
      userId,
      identity: verified.identity,
      authenticationTimeSeconds: verified.authenticationTimeSeconds,
      tokens: Buffer.from(JSON.stringify({ schemaVersion: 1, provider: issuer, subject,
        idToken: stepUpIdToken, accessToken: stepUpAccessToken, refreshToken: 'synthetic-step-up-refresh-token' })),
      accessExpiresAt,
      refreshExpiresAt,
    });
    privilegedCredential = activated.credential;
    privilegedCsrf = activated.csrfToken;

    ordinaryUserId = randomUUID();
    reviewSellerUserId = ordinaryUserId;
    const ordinarySubject = 'moderation-queue-unprivileged-reviewer';
    await db.query('INSERT INTO identity.users (id,email_verified,account_status) VALUES ($1,true,\'ACTIVE\')', [ordinaryUserId]);
    await db.query('INSERT INTO identity.user_identities (id,user_id,provider,provider_subject) VALUES ($1,$2,$3,$4)',
      [randomUUID(), ordinaryUserId, issuer, ordinarySubject]);
    await db.query("INSERT INTO identity.role_grants (user_id,role_code) VALUES ($1,'MODERATOR')", [ordinaryUserId]);
    const ordinaryIdToken = jwt({ sub: ordinarySubject, token_use: 'id', aud: clientId, email_verified: true,
      'cognito:username': ordinarySubject });
    const ordinaryAccessToken = jwt({ sub: ordinarySubject, token_use: 'access', client_id: clientId, scope: 'openid email' });
    const ordinaryTokenBundle = Buffer.from(JSON.stringify({ schemaVersion: 1, provider: issuer,
      subject: ordinarySubject, idToken: ordinaryIdToken, accessToken: ordinaryAccessToken,
      refreshToken: 'synthetic-ordinary-refresh-token' }));
    ordinaryCsrf = randomBytes(32).toString('base64url');
    ordinaryCredential = await new CreateUserSession(uow,
      new LocalTokenCipher(new Map([[1, localKey]]), 1, 'local')).execute(
      ordinaryUserId, ordinaryTokenBundle, refreshExpiresAt, accessExpiresAt, undefined, ordinaryCsrf);

    adminUserId = randomUUID();
    const adminSubject = `moderation-suspension-admin-${randomUUID()}`;
    await db.query('INSERT INTO identity.users (id,email_verified,account_status) VALUES ($1,true,\'ACTIVE\')', [adminUserId]);
    await db.query('INSERT INTO identity.user_identities (id,user_id,provider,provider_subject) VALUES ($1,$2,$3,$4)',
      [randomUUID(), adminUserId, issuer, adminSubject]);
    await db.query("INSERT INTO identity.role_grants (user_id,role_code) VALUES ($1,'ADMIN')", [adminUserId]);
    const adminIdToken = jwt({ sub: adminSubject, token_use: 'id', aud: clientId, email_verified: true,
      'cognito:username': adminSubject });
    const adminAccessToken = jwt({ sub: adminSubject, token_use: 'access', client_id: clientId, scope: 'openid email' });
    adminCsrf = randomBytes(32).toString('base64url');
    const adminUserSession = await new CreateUserSession(uow,
      new LocalTokenCipher(new Map([[1, localKey]]), 1, 'local')).execute(
      adminUserId,
      Buffer.from(JSON.stringify({ schemaVersion: 1, provider: issuer, subject: adminSubject,
        idToken: adminIdToken, accessToken: adminAccessToken, refreshToken: 'synthetic-admin-refresh-token' })),
      refreshExpiresAt, accessExpiresAt, undefined, adminCsrf);
    const adminBinding = randomBytes(32).toString('base64url');
    const adminAttempt = await new StoreStepUpAttempt(uow,
      new LocalTokenCipher(new Map([[1, localKey]]), 1, 'local'), 'http://localhost:3000')
      .execute(adminUserSession, 'http://localhost:3000', adminCsrf, adminBinding);
    const consumedAdminAttempt = await new ConsumeStepUpAttempt(uow)
      .execute(adminAttempt.state, adminBinding, adminUserSession);
    if (!consumedAdminAttempt) throw new Error('Production admin step-up fixture was not consumed.');
    const adminNowSeconds = Math.floor(Date.now() / 1000);
    const adminStepUpIdToken = jwt({ sub: adminSubject, token_use: 'id', aud: clientId, email_verified: true,
      nonce: adminAttempt.nonce, amr: ['mfa'], auth_time: adminNowSeconds,
      'cognito:username': adminSubject });
    const adminStepUpAccessToken = jwt({ sub: adminSubject, token_use: 'access', client_id: clientId, scope: 'openid email' });
    const adminVerifier = new CognitoTokenVerifier({ issuer, clientId, jwksUri: `${providerBase}/jwks`,
      requiredScopes: ['openid'], deploymentMode: 'local' });
    const verifiedAdmin = await adminVerifier.verifyLocalStepUpPair(
      adminStepUpIdToken, adminStepUpAccessToken, adminAttempt.nonce,
    );
    const activatedAdmin = await new ActivatePrivilegedSession(uow,
      new LocalTokenCipher(new Map([[1, localKey]]), 1, 'local'), 'local').execute({
      attemptId: consumedAdminAttempt.attemptId,
      originalSessionId: consumedAdminAttempt.sessionId,
      userId: adminUserId,
      identity: verifiedAdmin.identity,
      authenticationTimeSeconds: verifiedAdmin.authenticationTimeSeconds,
      tokens: Buffer.from(JSON.stringify({ schemaVersion: 1, provider: issuer, subject: adminSubject,
        idToken: adminStepUpIdToken, accessToken: adminStepUpAccessToken,
        refreshToken: 'synthetic-admin-step-up-refresh-token' })),
      accessExpiresAt,
      refreshExpiresAt,
    });
    adminCredential = activatedAdmin.credential;
    adminCsrf = activatedAdmin.csrfToken;

    await new TypeOrmUnitOfWork(db).execute(async manager => {
      const reviewerSellerId = randomUUID();
      const queueSellerId = randomUUID();
      reviewSellerProfileId = queueSellerId;
      await manager.query(`INSERT INTO seller.seller_profiles(id,user_id,current_profile_version,status)
        VALUES($1,$2,1,'APPROVED'),($3,$4,1,'APPROVED')`,
      [reviewerSellerId, userId, queueSellerId, ordinaryUserId]);
      await manager.query(`INSERT INTO seller.seller_profile_versions(seller_id,version,fake_display_name,fake_description)
        VALUES($1,1,'Reviewer seller','Reviewer seller description'),($2,1,'Fixture seller','Fixture seller description')`,
      [reviewerSellerId, queueSellerId]);
      const selfListingId = '00000000-0000-4000-8000-000000000000';
      await manager.query(`INSERT INTO listing.listings(id,seller_id,seller_user_id,current_version,status)
        VALUES($1,$2,$3,1,'PENDING_REVIEW')`, [selfListingId, reviewerSellerId, userId]);
      await manager.query(`INSERT INTO listing.listing_versions
        (listing_id,version,title,description,category_code,condition_code,created_at,submitted_at)
        VALUES($1,1,'Self-owned listing','Reviewers must not review their own listing',
          'electronics','used-good',$2,$3)`,
      [selfListingId, new Date(now.getTime() - 240_000), new Date(now.getTime() - 180_000)]);
      const listingIds = [
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
        '00000000-0000-4000-8000-000000000003',
      ];
      for (let index = 0; index < listingIds.length; index += 1) {
        const listingId = listingIds[index]!;
        const submittedAt = new Date(now.getTime() - (index < 2 ? 120_000 : 60_000));
        await manager.query(`INSERT INTO listing.listings(id,seller_id,seller_user_id,current_version,status)
          VALUES($1,$2,$3,1,'PENDING_REVIEW')`, [listingId, queueSellerId, ordinaryUserId]);
        await manager.query(`INSERT INTO listing.listing_versions
          (listing_id,version,title,description,category_code,condition_code,created_at,submitted_at)
          VALUES($1,1,$2,'Queue fixture description','electronics','used-good',$3,$4)`,
        [listingId, `Queue fixture ${index + 1}`, new Date(submittedAt.getTime() - 60_000), submittedAt]);
      }

      const listingId = listingIds[0]!;
      const manifestId = randomUUID();
      const uploadIntentId = randomUUID();
      const assetId = randomUUID();
      previewAssetId = assetId;
      const submittedAt = new Date(now.getTime() - 120_000);
      await manager.query(`INSERT INTO listing.media_manifests
        (id,listing_id,listing_version,owner_user_id,revision,state,is_current,submitted_at,created_at)
        VALUES($1,$2,1,$3,1,'DRAFT',true,NULL,$4)`,
      [manifestId, listingId, ordinaryUserId, new Date(submittedAt.getTime() - 60_000)]);
      await manager.query(`INSERT INTO listing.media_upload_intents
        (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
         quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,
         expires_at,source_version_id,source_sha256,storage_completed_at,admitted_at,processing_deadline,created_at)
        VALUES($1,$2,$3,1,$4,1,'fixture-quarantine',$5,4,'image/png',$6,'ADMITTED',
          $7,$8,$6,$9,$10,$11,$12)`,
      [uploadIntentId, ordinaryUserId, listingId, manifestId, `fixture/${uploadIntentId}`, 'a'.repeat(64),
        new Date(submittedAt.getTime() + 10 * 60_000), `source-version-${assetId}`,
        new Date(submittedAt.getTime() - 10_000), new Date(submittedAt.getTime() - 9_000),
        new Date(submittedAt.getTime() + 60 * 60_000), new Date(submittedAt.getTime() - 30_000)]);
      await manager.query(`INSERT INTO listing.media_assets
        (id,upload_intent_id,owner_user_id,listing_id,source_bucket,source_key,source_version_id,
         source_sha256,original_bytes,detected_content_type,width,height,processor_version,state)
        VALUES($1,$2,$3,$4,'fixture-quarantine',$5,$6,$7,4,'image/png',2,2,'fixture-processor','READY')`,
      [assetId, uploadIntentId, ordinaryUserId, listingId, `fixture/${uploadIntentId}`,
        `source-version-${assetId}`, 'a'.repeat(64)]);
      await manager.query(`INSERT INTO listing.media_asset_variants
        (id,asset_id,variant,object_bucket,object_key,object_version_id,sha256,size_bytes,width,height)
        VALUES($1,$2,'THUMBNAIL','listing-processed-integration',$3,$4,$5,4,2,2),
              ($6,$2,'DETAIL','listing-processed-integration',$7,$8,$5,4,2,2)`,
      [randomUUID(), assetId, `processed/${assetId}/thumbnail.webp`, `thumbnail-version-${assetId}`,
        'a'.repeat(64), randomUUID(), `processed/${assetId}/detail.webp`, `detail-version-${assetId}`]);
      await manager.query(`INSERT INTO listing.media_manifest_items
        (id,manifest_id,listing_id,listing_version,owner_user_id,asset_id,position)
        VALUES($1,$2,$3,1,$4,$5,0)`, [randomUUID(), manifestId, listingId, ordinaryUserId, assetId]);
      await manager.query(`UPDATE listing.media_manifests SET state='SUBMITTED',submitted_at=$2 WHERE id=$1`,
        [manifestId, submittedAt]);
    });

    const module = await Test.createTestingModule({ imports: [InternalAppModule] }).compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (publicApp) await publicApp.close();
    if (jwksServer) await new Promise<void>(resolve => jwksServer.close(() => resolve()));
    if (dispose) await dispose();
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('serves an authenticated, stable, private keyset page through production wiring', async () => {
    const response = await request(app.getHttpServer())
      .post('/internal/moderation/listings/queue/read')
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: privilegedCredential, csrfToken: privilegedCsrf,
        origin: 'http://localhost:3000', limit: 2 })
      .expect(200)
      .expect('Cache-Control', 'no-store');

    expect(Object.keys(response.body).sort()).toEqual(['items', 'nextCursor']);
    expect(response.body.items).toHaveLength(2);
    expect(response.body.items.map((item: { title: string }) => item.title)).toEqual([
      'Queue fixture 1', 'Queue fixture 2',
    ]);
    expect(response.body.items.map((item: { listingId: string }) => item.listingId))
      .not.toContain('00000000-0000-4000-8000-000000000000');
    expect(response.body.items[0].submittedAt).toBe(response.body.items[1].submittedAt);
    expect(response.body.items[0].listingId.localeCompare(response.body.items[1].listingId)).toBeLessThan(0);
    expect(response.body.items[0]).toMatchObject({
      listingId: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      version: '1',
      title: 'Queue fixture 1',
      categoryCode: 'electronics',
      conditionCode: 'used-good',
      submittedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
    });
    expect(JSON.stringify(response.body)).not.toMatch(/email|phone|contact|objectKey|storageKey|quarantine/i);
    expect(typeof response.body.nextCursor).toBe('string');

    const secondPage = await request(app.getHttpServer())
      .post('/internal/moderation/listings/queue/read')
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: privilegedCredential, csrfToken: privilegedCsrf,
        origin: 'http://localhost:3000', limit: 2, cursor: response.body.nextCursor })
      .expect(200)
      .expect('Cache-Control', 'no-store');
    expect(secondPage.body.items).toHaveLength(1);
    expect(secondPage.body.items[0].listingId).not.toBe(response.body.items[0].listingId);
    expect(secondPage.body.items[0].listingId).not.toBe(response.body.items[1].listingId);
    expect(secondPage.body.nextCursor).toBeNull();
  });

  it('keeps the runtime route and response aligned with the internal OpenAPI contract', async () => {
    const contract = load(readFileSync(join(__dirname, '../../../packages/contracts/internal-openapi.yaml'), 'utf8')) as InternalContract;
    const route = contract.paths['/internal/moderation/listings/queue/read']?.post;

    expect(route).toBeDefined();
    expect(route?.operationId).toBe('readInternalListingReviewQueue');
    expect(route?.requestBody.required).toBe(true);
    expect(route?.requestBody.content['application/json'].schema).toEqual({
      $ref: '#/components/schemas/ReadListingReviewQueueCommand',
    });
    expect(route?.responses['200']?.headers?.['Cache-Control']?.schema).toEqual({
      type: 'string', const: 'no-store',
    });
    expect(route?.responses['200']?.content?.['application/json']?.schema).toEqual({
      $ref: '#/components/schemas/ListingReviewQueuePage',
    });
    for (const status of ['400', '401', '403', '503']) {
      expect(route?.responses[status]).toEqual({ $ref: '#/components/responses/SafeError' });
    }

    const requestSchema = contract.components.schemas.ReadListingReviewQueueCommand;
    expect(requestSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['credential', 'csrfToken', 'origin'],
      properties: {
        credential: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' },
        csrfToken: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' },
        origin: { type: 'string', format: 'uri', maxLength: 2048 },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
        cursor: { type: 'string', maxLength: 512 },
      },
    });
    expect(contract.components.schemas.ListingReviewQueuePage).toMatchObject({
      type: 'object', additionalProperties: false, required: ['items', 'nextCursor'],
    });
    const itemSchema = contract.components.schemas.ListingReviewQueueItem as {
      required: string[]; properties: Record<string, unknown>; additionalProperties: boolean;
    };
    expect(itemSchema.additionalProperties).toBe(false);
    expect(Object.keys(itemSchema.properties).sort()).toEqual([...itemSchema.required].sort());

    const response = await request(app.getHttpServer())
      .post('/internal/moderation/listings/queue/read')
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: privilegedCredential, csrfToken: privilegedCsrf,
        origin: 'http://localhost:3000', limit: 1 })
      .expect(200)
      .expect('Cache-Control', 'no-store');
    expect(Object.keys(response.body).sort()).toEqual(['items', 'nextCursor']);
    expect(Object.keys(response.body.items[0]).sort()).toEqual([...itemSchema.required].sort());
    expect(response.body.items[0]).toMatchObject({
      listingId: expect.any(String), version: '1', submittedAt: expect.any(String),
      title: expect.any(String), categoryCode: expect.any(String), conditionCode: expect.any(String),
    });
  });

  it('reads the submitted content and signs only READY media versions for an authorized reviewer', async () => {
    const response = await request(app.getHttpServer())
      .post('/internal/moderation/listings/00000000-0000-4000-8000-000000000001/preview/read')
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: privilegedCredential, csrfToken: privilegedCsrf,
        origin: 'http://localhost:3000', version: '1' })
      .expect(200)
      .expect('Cache-Control', 'no-store');

    expect(Object.keys(response.body).sort()).toEqual([
      'categoryCode', 'conditionCode', 'description', 'images', 'listingId', 'listingVersion',
      'manifestRevision', 'submittedAt', 'title',
    ]);
    expect(response.body).toMatchObject({
      listingId: '00000000-0000-4000-8000-000000000001',
      listingVersion: '1',
      manifestRevision: '1',
      title: 'Queue fixture 1',
      description: 'Queue fixture description',
      categoryCode: 'electronics',
      conditionCode: 'used-good',
    });
    expect(response.body.images).toHaveLength(1);
    expect(Object.keys(response.body.images[0]).sort()).toEqual(['assetId', 'detail', 'position', 'thumbnail']);
    expect(response.body.images[0]).toMatchObject({ assetId: previewAssetId, position: 0 });
    for (const [variant, expectedVersion] of [
      ['thumbnail', `thumbnail-version-${previewAssetId}`],
      ['detail', `detail-version-${previewAssetId}`],
    ] as const) {
      expect(Object.keys(response.body.images[0][variant]).sort()).toEqual(['expiresAt', 'url']);
      const signedUrl = new URL(response.body.images[0][variant].url);
      expect(signedUrl.searchParams.get('X-Amz-Expires')).toBe('60');
      expect(signedUrl.searchParams.get('versionId')).toBe(expectedVersion);
      expect(signedUrl.pathname).toContain(`/processed/${previewAssetId}/${variant}.webp`);
      expect(response.body.images[0][variant].expiresAt).toEqual(expect.any(String));
    }
    expect(JSON.stringify(response.body)).not.toMatch(/email|phone|contact|quarantine/i);

    const contract = load(readFileSync(join(__dirname, '../../../packages/contracts/internal-openapi.yaml'), 'utf8')) as InternalContract;
    const route = contract.paths['/internal/moderation/listings/{listingId}/preview/read']?.post;
    expect(route?.operationId).toBe('readInternalListingReviewPreview');
    expect(route?.requestBody.content['application/json'].schema).toEqual({
      $ref: '#/components/schemas/ReadListingReviewPreviewCommand',
    });
    expect(route?.responses['200']?.headers?.['Cache-Control']?.schema).toEqual({ type: 'string', const: 'no-store' });
    expect(route?.responses['200']?.content?.['application/json']?.schema).toEqual({
      $ref: '#/components/schemas/ListingReviewPreview',
    });
    const previewSchema = contract.components.schemas.ListingReviewPreview as {
      required: string[]; properties: Record<string, unknown>; additionalProperties: boolean;
    };
    expect(previewSchema.additionalProperties).toBe(false);
    expect(Object.keys(response.body).sort()).toEqual([...previewSchema.required].sort());
    const imageSchema = contract.components.schemas.ListingReviewPreviewImage as {
      required: string[]; properties: Record<string, unknown>; additionalProperties: boolean;
    };
    expect(imageSchema.additionalProperties).toBe(false);
    expect(Object.keys(response.body.images[0]).sort()).toEqual([...imageSchema.required].sort());
    const mediaUrlSchema = contract.components.schemas.ListingReviewPreviewMediaUrl as {
      required: string[]; properties: Record<string, unknown>; additionalProperties: boolean;
    };
    expect(mediaUrlSchema.additionalProperties).toBe(false);
    expect(Object.keys(response.body.images[0].thumbnail).sort()).toEqual([...mediaUrlSchema.required].sort());
  });

  it('rejects a non-privileged session and malformed query through production guards and error serialization', async () => {
    const forbidden = await request(app.getHttpServer())
      .post('/internal/moderation/listings/queue/read')
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: ordinaryCredential, csrfToken: ordinaryCsrf, origin: 'http://localhost:3000' })
      .expect(403)
      .expect('Cache-Control', 'no-store');
    expect(forbidden.body).toMatchObject({ code: 'FORBIDDEN' });
    expect(Object.keys(forbidden.body).sort()).toEqual(['code', 'message', 'requestId']);
    expect(forbidden.headers['x-request-id']).toBe(forbidden.body.requestId);

    const malformedQuery = await request(app.getHttpServer())
      .post('/internal/moderation/listings/queue/read')
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: privilegedCredential, csrfToken: privilegedCsrf,
        origin: 'http://localhost:3000', limit: 51 })
      .expect(400)
      .expect('Cache-Control', 'no-store');
    expect(malformedQuery.body).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(Object.keys(malformedQuery.body).sort()).toEqual(['code', 'message', 'requestId']);
    expect(malformedQuery.headers['x-request-id']).toBe(malformedQuery.body.requestId);

    await request(app.getHttpServer())
      .post('/internal/moderation/listings/queue/read')
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: privilegedCredential, csrfToken: privilegedCsrf,
        origin: 'http://localhost:3000', unexpected: true })
      .expect(400)
      .expect('Cache-Control', 'no-store');

    const previewForbidden = await request(app.getHttpServer())
      .post('/internal/moderation/listings/00000000-0000-4000-8000-000000000001/preview/read')
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: ordinaryCredential, csrfToken: ordinaryCsrf,
        origin: 'http://localhost:3000', version: '1' })
      .expect(403)
      .expect('Cache-Control', 'no-store');
    expect(previewForbidden.body).toMatchObject({ code: 'FORBIDDEN' });
    expect(Object.keys(previewForbidden.body).sort()).toEqual(['code', 'message', 'requestId']);

    const malformedPreview = await request(app.getHttpServer())
      .post('/internal/moderation/listings/00000000-0000-4000-8000-000000000001/preview/read')
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: privilegedCredential, csrfToken: privilegedCsrf,
        origin: 'http://localhost:3000', version: '0' })
      .expect(400)
      .expect('Cache-Control', 'no-store');
    expect(malformedPreview.body).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(Object.keys(malformedPreview.body).sort()).toEqual(['code', 'message', 'requestId']);

    await request(app.getHttpServer())
      .post('/internal/moderation/listings/not-a-uuid/preview/read')
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: privilegedCredential, csrfToken: privilegedCsrf,
        origin: 'http://localhost:3000', version: '1' })
      .expect(400)
      .expect('Cache-Control', 'no-store');
  });

  it('does not register the internal moderation route on the public API composition', async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    publicApp = module.createNestApplication();
    try {
      await publicApp.init();
      await request(publicApp.getHttpServer())
        .post('/internal/moderation/listings/queue/read')
        .set('x-internal-service-credential', serviceCredential)
        .send({ credential: privilegedCredential, csrfToken: privilegedCsrf,
          origin: 'http://localhost:3000' })
        .expect(404);
      await request(publicApp.getHttpServer())
        .post('/internal/moderation/listings/00000000-0000-4000-8000-000000000001/preview/read')
        .set('x-internal-service-credential', serviceCredential)
        .send({ credential: privilegedCredential, csrfToken: privilegedCsrf,
          origin: 'http://localhost:3000', version: '1' })
        .expect(404);
      await request(publicApp.getHttpServer())
        .post('/internal/moderation/listings/00000000-0000-4000-8000-000000000001/review')
        .set('x-internal-service-credential', serviceCredential)
        .send({ credential: privilegedCredential, csrfToken: privilegedCsrf,
          origin: 'http://localhost:3000', idempotencyKey: randomUUID(),
          command: { testData: true, listingVersion: '1', decision: 'APPROVED',
            reason: 'Fixture content meets listing rules' } })
        .expect(404);
      await request(publicApp.getHttpServer())
        .post('/internal/moderation/listings/00000000-0000-4000-8000-000000000001/suspend')
        .set('x-internal-service-credential', serviceCredential)
        .send({ credential: adminCredential, csrfToken: adminCsrf,
          origin: 'http://localhost:3000', idempotencyKey: randomUUID(),
          command: { testData: true, reason: 'Fixture suspension requires review' } })
        .expect(404);
      await request(publicApp.getHttpServer())
        .post('/internal/moderation/listings/00000000-0000-4000-8000-000000000001/own-history/read')
        .set('x-internal-service-credential', serviceCredential)
        .send({ credential: ordinaryCredential, csrfToken: ordinaryCsrf, origin: 'http://localhost:3000' })
        .expect(404);
    } finally {
      await publicApp.close();
      publicApp = undefined;
    }
  });

  it('rechecks the current database permission after a committed moderator grant removal', async () => {
    await db.query("DELETE FROM identity.role_grants WHERE user_id=$1 AND role_code='MODERATOR'", [userId]);

    const response = await request(app.getHttpServer())
      .post('/internal/moderation/listings/queue/read')
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: privilegedCredential, csrfToken: privilegedCsrf,
        origin: 'http://localhost:3000' })
      .expect(403)
      .expect('Cache-Control', 'no-store');
    expect(response.body).toMatchObject({ code: 'FORBIDDEN' });
    expect(response.headers['x-request-id']).toBe(response.body.requestId);
    await db.query("INSERT INTO identity.role_grants(user_id,role_code) VALUES($1,'MODERATOR')", [userId]);
  });

  it.each([true, false])('serializes review and grant removal (review first: %s)', async reviewFirst => {
    const listingId = randomUUID();
    await seedPendingReviewListing(listingId, 'Review grant locking fixture');
    const gate = db.createQueryRunner();
    await gate.connect();
    await gate.startTransaction();
    const [{ pid }] = await gate.query('SELECT pg_backend_pid() AS pid') as Array<{ pid: number }>;
    const waitForBlocker = async (blocker: number): Promise<number> => {
      const deadline = Date.now() + 1200;
      do {
        const [row] = await db.query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',
          [blocker]) as Array<{ pid: number }>;
        if (row) return row.pid;
        await new Promise(resolve => setTimeout(resolve, 10));
      } while (Date.now() < deadline);
      throw new Error('Expected PostgreSQL lock dependency was not observed.');
    };
    const removeGrant = "DELETE FROM identity.role_grants WHERE user_id=$1 AND role_code='MODERATOR'";
    const review = () => request(app.getHttpServer()).post(`/internal/moderation/listings/${listingId}/review`)
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: privilegedCredential, csrfToken: privilegedCsrf, origin: 'http://localhost:3000',
        idempotencyKey: randomUUID(), command: { testData: true, listingVersion: '1', decision: 'APPROVED',
          reason: 'Content meets the listing requirements' } }).then(response => response);
    const pending: Promise<unknown>[] = [];
    try {
      if (reviewFirst) {
        await gate.query('SELECT id FROM listing.listings WHERE id=$1 FOR NO KEY UPDATE', [listingId]);
      } else {
        await gate.query(removeGrant, [userId]);
      }
      const response = review();
      pending.push(response);
      const reviewerPid = await waitForBlocker(pid);
      if (reviewFirst) {
        const removal = db.query(removeGrant, [userId]);
        pending.push(removal);
        void removal.catch(() => undefined);
        await waitForBlocker(reviewerPid);
      }
      await gate.commitTransaction();
      expect((await response).status).toBe(reviewFirst ? 200 : 403);
      await Promise.all(pending);
      expect((await review()).status).toBe(403);
      const count = reviewFirst ? 1 : 0;
      expect(await db.query(`SELECT
        (SELECT count(*)::int FROM moderation.listing_reviews WHERE listing_id=$1) AS decisions,
        (SELECT count(*)::int FROM integration.audit_logs WHERE resource_id=$1) AS audits,
        (SELECT count(*)::int FROM integration.outbox_events WHERE aggregate_id=$1) AS events,
        (SELECT count(*)::int FROM integration.command_idempotency WHERE result_resource_id=$1) AS commands`,
      [listingId])).toEqual([{ decisions: count, audits: count, events: count, commands: count }]);
    } finally {
      if (gate.isTransactionActive) await gate.rollbackTransaction();
      await Promise.allSettled(pending);
      await gate.release();
      await db.query("INSERT INTO identity.role_grants(user_id,role_code) VALUES($1,'MODERATOR') ON CONFLICT DO NOTHING", [userId]);
    }
  });

  it('returns review reasons only to the owner through the production session and PostgreSQL route', async () => {
    const listingId = randomUUID();
    await seedPendingReviewListing(listingId, 'Owner history privacy fixture');
    await db.query(`INSERT INTO listing.listing_versions
      (listing_id,version,title,description,category_code,condition_code,created_at,submitted_at)
      VALUES($1,2,'Owner history second version','Second version for history ordering','electronics','used-good',
        clock_timestamp()-interval '30 seconds',clock_timestamp()-interval '25 seconds')`, [listingId]);
    await db.query("UPDATE listing.listings SET current_version=2,status='REJECTED' WHERE id=$1", [listingId]);
    await db.query(`INSERT INTO moderation.listing_reviews
      (id,listing_id,listing_version,subject_user_id,reviewer_id,decision,reason)
      VALUES($1,$2,1,$3,$4,'APPROVED','The first submitted version meets the content rules'),
            ($5,$2,2,$3,$4,'REJECTED','Please add evidence that supports this description')`,
    [randomUUID(), listingId, ordinaryUserId, adminUserId, randomUUID()]);

    const response = await request(app.getHttpServer())
      .post(`/internal/moderation/listings/${listingId}/own-history/read`)
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: ordinaryCredential, csrfToken: ordinaryCsrf,
        origin: 'http://localhost:3000' })
      .expect(200)
      .expect('Cache-Control', 'no-store');
    expect(response.body).toMatchObject({ listingId, items: [
      { listingVersion: '2', decision: 'REJECTED', reason: 'Please add evidence that supports this description' },
      { listingVersion: '1', decision: 'APPROVED', reason: 'The first submitted version meets the content rules' },
    ] });
    expect(response.body.items[0].decidedAt).toEqual(expect.any(String));
    expect(Number.isNaN(Date.parse(response.body.items[0].decidedAt))).toBe(false);

    const contract = load(readFileSync(join(__dirname, '../../../packages/contracts/internal-openapi.yaml'), 'utf8')) as InternalContract;
    const operation = contract.paths['/internal/moderation/listings/{listingId}/own-history/read']?.post;
    expect(operation?.operationId).toBe('readOwnListingReviewHistory');
    expect(operation?.requestBody.content['application/json'].schema)
      .toEqual({ $ref: '#/components/schemas/ReadOwnListingReviewHistoryCommand' });
    expect(operation?.responses['200']?.headers?.['Cache-Control']?.schema)
      .toEqual({ type: 'string', const: 'no-store' });
    expect(operation?.responses['200']?.content?.['application/json']?.schema)
      .toEqual({ $ref: '#/components/schemas/OwnListingReviewHistory' });
    expect(Object.keys(response.body).sort()).toEqual(
      [...(contract.components.schemas.OwnListingReviewHistory.required as string[])].sort());
    expect(Object.keys(response.body.items[0]).sort()).toEqual(
      [...(contract.components.schemas.OwnListingReviewHistoryItem.required as string[])].sort());

    const otherAccount = await request(app.getHttpServer())
      .post(`/internal/moderation/listings/${listingId}/own-history/read`)
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: privilegedCredential, csrfToken: privilegedCsrf,
        origin: 'http://localhost:3000' })
      .expect(404)
      .expect('Cache-Control', 'no-store');
    expect(JSON.stringify(otherAccount.body)).not.toContain('Please add evidence');
  });

  it('records an approved decision for the exact submitted version through the production route', async () => {
    const idempotencyKey = randomUUID();
    const command = { testData: true, listingVersion: '1', decision: 'APPROVED',
      reason: '  Fixture content meets listing rules  ' };
    const response = await request(app.getHttpServer())
      .post('/internal/moderation/listings/00000000-0000-4000-8000-000000000001/review')
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: privilegedCredential, csrfToken: privilegedCsrf,
        origin: 'http://localhost:3000', idempotencyKey, command })
      .expect(200)
      .expect('Cache-Control', 'no-store');

    expect(response.body).toEqual({ listingId: '00000000-0000-4000-8000-000000000001',
      listingVersion: '1', decision: 'APPROVED', status: 'APPROVED', version: '2' });
    expect(await db.query('SELECT status,version::text AS version FROM listing.listings WHERE id=$1',
      ['00000000-0000-4000-8000-000000000001'])).toEqual([{ status: 'APPROVED', version: '2' }]);
    expect(await db.query('SELECT decision,reason,reviewer_id,subject_user_id FROM moderation.listing_reviews WHERE listing_id=$1',
      ['00000000-0000-4000-8000-000000000001'])).toEqual([{
      decision: 'APPROVED', reason: 'Fixture content meets listing rules',
      reviewer_id: userId, subject_user_id: reviewSellerUserId,
    }]);
    expect(await db.query("SELECT action,reason FROM integration.audit_logs WHERE action='listing.reviewed' AND resource_id=$1",
      ['00000000-0000-4000-8000-000000000001'])).toEqual([{
      action: 'listing.reviewed', reason: 'Fixture content meets listing rules',
    }]);
    const reviewEvents = await db.query("SELECT event_type,schema_version,payload FROM integration.outbox_events WHERE event_type='listing.reviewed.v1' AND aggregate_id=$1",
      ['00000000-0000-4000-8000-000000000001']);
    expect(reviewEvents).toEqual([{
      event_type: 'listing.reviewed.v1', schema_version: 1,
      payload: { listingId: '00000000-0000-4000-8000-000000000001', listingVersion: '1',
        decision: 'APPROVED', testData: true },
    }]);
    expectPayloadMatchesEventSchema('listing-reviewed.v1.schema.json', reviewEvents[0].payload);
    expect(await db.query("SELECT count(*)::int AS count FROM listing.publications WHERE listing_id=$1",
      ['00000000-0000-4000-8000-000000000001'])).toEqual([{ count: 0 }]);

    const replay = await request(app.getHttpServer())
      .post('/internal/moderation/listings/00000000-0000-4000-8000-000000000001/review')
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: privilegedCredential, csrfToken: privilegedCsrf,
        origin: 'http://localhost:3000', idempotencyKey, command })
      .expect(200);
    expect(replay.body).toEqual(response.body);
    await request(app.getHttpServer())
      .post('/internal/moderation/listings/00000000-0000-4000-8000-000000000001/review')
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: privilegedCredential, csrfToken: privilegedCsrf,
        origin: 'http://localhost:3000', idempotencyKey,
        command: { ...command, reason: 'Different content decision reason' } })
      .expect(409);

    const contract = load(readFileSync(join(__dirname, '../../../packages/contracts/internal-openapi.yaml'), 'utf8')) as InternalContract;
    const route = contract.paths['/internal/moderation/listings/{listingId}/review']?.post;
    expect(route?.operationId).toBe('decideInternalListingReview');
    expect(route?.requestBody.content['application/json'].schema).toEqual({
      $ref: '#/components/schemas/InternalListingReviewCommand',
    });
    expect(route?.responses['200']?.headers?.['Cache-Control']?.schema).toEqual({ type: 'string', const: 'no-store' });
    expect(route?.responses['200']?.content?.['application/json']?.schema).toEqual({
      $ref: '#/components/schemas/ListingReviewDecisionResult',
    });
    for (const status of ['400', '401', '403', '409', '503']) {
      expect(route?.responses[status]).toEqual({ $ref: '#/components/responses/SafeError' });
    }
    const commandSchema = contract.components.schemas.ListingReviewDecisionCommand as {
      required: string[]; properties: Record<string, unknown>; additionalProperties: boolean;
    };
    expect(commandSchema).toMatchObject({
      additionalProperties: false,
      required: ['testData', 'listingVersion', 'decision', 'reason'],
      properties: {
        testData: { type: 'boolean', const: true },
        listingVersion: { type: 'string', pattern: '^[1-9][0-9]{0,18}$' },
        decision: { type: 'string', enum: ['APPROVED', 'REJECTED'] },
        reason: { type: 'string', minLength: 10, maxLength: 1000 },
      },
    });
    expect(Object.keys(response.body).sort()).toEqual(
      [...(contract.components.schemas.ListingReviewDecisionResult as { required: string[] }).required].sort(),
    );
  });

  it('allows content review after seller eligibility is lost and does not publish on approval', async () => {
    await db.query("UPDATE seller.seller_profiles SET status='SUSPENDED', version=version+1 WHERE id=$1",
      [reviewSellerProfileId]);
    const response = await request(app.getHttpServer())
      .post('/internal/moderation/listings/00000000-0000-4000-8000-000000000003/review')
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: privilegedCredential, csrfToken: privilegedCsrf,
        origin: 'http://localhost:3000', idempotencyKey: randomUUID(),
        command: { testData: true, listingVersion: '1', decision: 'APPROVED',
          reason: 'Content is acceptable for publication review' } })
      .expect(200)
      .expect('Cache-Control', 'no-store');
    expect(response.body.status).toBe('APPROVED');
    expect(await db.query('SELECT status FROM listing.listings WHERE id=$1',
      ['00000000-0000-4000-8000-000000000003'])).toEqual([{ status: 'APPROVED' }]);
    expect(await db.query('SELECT count(*)::int AS count FROM listing.publications WHERE listing_id=$1',
      ['00000000-0000-4000-8000-000000000003'])).toEqual([{ count: 0 }]);
  });

  it('records rejection for the submitted content version without changing its history', async () => {
    const response = await request(app.getHttpServer())
      .post('/internal/moderation/listings/00000000-0000-4000-8000-000000000002/review')
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: privilegedCredential, csrfToken: privilegedCsrf,
        origin: 'http://localhost:3000', idempotencyKey: randomUUID(),
        command: { testData: true, listingVersion: '1', decision: 'REJECTED', reason: '0123456789' } })
      .expect(200);
    expect(response.body).toMatchObject({ listingVersion: '1', decision: 'REJECTED', status: 'REJECTED' });
    expect(await db.query('SELECT status,current_version::text AS current_version FROM listing.listings WHERE id=$1',
      ['00000000-0000-4000-8000-000000000002'])).toEqual([{ status: 'REJECTED', current_version: '1' }]);
    expect(await db.query('SELECT decision,reason FROM moderation.listing_reviews WHERE listing_id=$1',
      ['00000000-0000-4000-8000-000000000002'])).toEqual([{ decision: 'REJECTED', reason: '0123456789' }]);
  });

  it('rejects non-privileged reviewers, self-review and invalid review reasons', async () => {
    const base = { origin: 'http://localhost:3000', idempotencyKey: randomUUID(),
      command: { testData: true, listingVersion: '1', decision: 'REJECTED', reason: 'This reason is long enough' } };
    await request(app.getHttpServer())
      .post('/internal/moderation/listings/00000000-0000-4000-8000-000000000003/review')
      .set('x-internal-service-credential', serviceCredential)
      .send({ ...base, credential: ordinaryCredential, csrfToken: ordinaryCsrf })
      .expect(403);

    await request(app.getHttpServer())
      .post('/internal/moderation/listings/00000000-0000-4000-8000-000000000000/review')
      .set('x-internal-service-credential', serviceCredential)
      .send({ ...base, credential: privilegedCredential, csrfToken: privilegedCsrf })
      .expect(403);

    await request(app.getHttpServer())
      .post('/internal/moderation/listings/00000000-0000-4000-8000-000000000005/review')
      .set('x-internal-service-credential', serviceCredential)
      .send({ ...base, credential: privilegedCredential, csrfToken: privilegedCsrf,
        idempotencyKey: randomUUID(), command: { ...base.command, reason: 'too short' } })
      .expect(400);
    expect(await db.query('SELECT count(*)::int AS count FROM moderation.listing_reviews WHERE listing_id=$1',
      ['00000000-0000-4000-8000-000000000005'])).toEqual([{ count: 0 }]);
  });

  it('rolls back the decision, listing state, audit and idempotency when the outbox write fails', async () => {
    const idempotencyKey = randomUUID();
    const listingId = '00000000-0000-4000-8000-000000000005';
    await seedPendingReviewListing(listingId, 'Rollback review fixture');
    await db.query(`CREATE FUNCTION integration.reject_listing_review_event_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.event_type='listing.reviewed.v1' THEN RAISE EXCEPTION 'fixture listing review outbox unavailable'; END IF; RETURN NEW; END $$`);
    await db.query(`CREATE TRIGGER reject_listing_review_event_fixture BEFORE INSERT ON integration.outbox_events
      FOR EACH ROW EXECUTE FUNCTION integration.reject_listing_review_event_fixture()`);
    try {
      const response = await request(app.getHttpServer())
        .post(`/internal/moderation/listings/${listingId}/review`)
        .set('x-internal-service-credential', serviceCredential)
        .send({ credential: privilegedCredential, csrfToken: privilegedCsrf,
          origin: 'http://localhost:3000', idempotencyKey,
          command: { testData: true, listingVersion: '1', decision: 'APPROVED',
            reason: 'Fixture content meets listing rules' } })
        .expect(500);
      expect(response.body).toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(await db.query('SELECT status,version::text AS version FROM listing.listings WHERE id=$1',
        [listingId])).toEqual([{ status: 'PENDING_REVIEW', version: '1' }]);
      expect(await db.query('SELECT count(*)::int AS count FROM moderation.listing_reviews WHERE listing_id=$1',
        [listingId])).toEqual([{ count: 0 }]);
      expect(await db.query("SELECT count(*)::int AS count FROM integration.audit_logs WHERE action='listing.reviewed' AND resource_id=$1",
        [listingId])).toEqual([{ count: 0 }]);
      expect(await db.query("SELECT count(*)::int AS count FROM integration.command_idempotency WHERE operation='listing.review' AND idempotency_key=$1",
        [idempotencyKey])).toEqual([{ count: 0 }]);
    } finally {
      await db.query('DROP TRIGGER reject_listing_review_event_fixture ON integration.outbox_events');
      await db.query('DROP FUNCTION integration.reject_listing_review_event_fixture()');
    }
  });

  it('allows only one concurrent decision for a submitted version through production sessions', async () => {
    const listingId = '00000000-0000-4000-8000-000000000004';
    await seedPendingReviewListing(listingId, 'Concurrent review fixture');

    const secondReviewerId = randomUUID();
    const secondSubject = `moderation-concurrent-reviewer-${randomUUID()}`;
    await db.query('INSERT INTO identity.users(id,email_verified) VALUES($1,true)', [secondReviewerId]);
    await db.query('INSERT INTO identity.user_identities(id,user_id,provider,provider_subject) VALUES($1,$2,$3,$4)',
      [randomUUID(), secondReviewerId, issuer, secondSubject]);
    await db.query("INSERT INTO identity.role_grants(user_id,role_code) VALUES($1,'MODERATOR')", [secondReviewerId]);
    const secondCsrf = randomBytes(32).toString('base64url');
    const secondIdToken = jwt({ sub: secondSubject, token_use: 'id', aud: clientId,
      email_verified: true, 'cognito:username': secondSubject });
    const secondAccessToken = jwt({ sub: secondSubject, token_use: 'access', client_id: clientId, scope: 'openid email' });
    const secondUserSession = await new CreateUserSession(new TypeOrmUnitOfWork(db),
      new LocalTokenCipher(new Map([[1, localKey]]), 1, 'local')).execute(
      secondReviewerId,
      Buffer.from(JSON.stringify({ schemaVersion: 1, provider: issuer, subject: secondSubject,
        idToken: secondIdToken, accessToken: secondAccessToken, refreshToken: 'synthetic-reviewer-refresh-token' })),
      new Date(Date.now() + 24 * 60 * 60_000), new Date(Date.now() + 30 * 60_000), undefined, secondCsrf);

    const binding = randomBytes(32).toString('base64url');
    const attempt = await new StoreStepUpAttempt(new TypeOrmUnitOfWork(db),
      new LocalTokenCipher(new Map([[1, localKey]]), 1, 'local'), 'http://localhost:3000')
      .execute(secondUserSession, 'http://localhost:3000', secondCsrf, binding);
    const consumed = await new ConsumeStepUpAttempt(new TypeOrmUnitOfWork(db))
      .execute(attempt.state, binding, secondUserSession);
    if (!consumed) throw new Error('Production step-up attempt fixture was not consumed.');
    const nowSeconds = Math.floor(Date.now() / 1000);
    const stepUpIdToken = jwt({ sub: secondSubject, token_use: 'id', aud: clientId, email_verified: true,
      nonce: attempt.nonce, amr: ['mfa'], auth_time: nowSeconds, 'cognito:username': secondSubject });
    const stepUpAccessToken = jwt({ sub: secondSubject, token_use: 'access', client_id: clientId, scope: 'openid email' });
    const verifier = new CognitoTokenVerifier({ issuer, clientId, jwksUri: `${providerBase}/jwks`,
      requiredScopes: ['openid'], deploymentMode: 'local' });
    const verified = await verifier.verifyLocalStepUpPair(stepUpIdToken, stepUpAccessToken, attempt.nonce);
    const second = await new ActivatePrivilegedSession(new TypeOrmUnitOfWork(db),
      new LocalTokenCipher(new Map([[1, localKey]]), 1, 'local'), 'local').execute({
      attemptId: consumed.attemptId, originalSessionId: consumed.sessionId, userId: secondReviewerId,
      identity: verified.identity, authenticationTimeSeconds: verified.authenticationTimeSeconds,
      tokens: Buffer.from(JSON.stringify({ schemaVersion: 1, provider: issuer, subject: secondSubject,
        idToken: stepUpIdToken, accessToken: stepUpAccessToken, refreshToken: 'synthetic-concurrent-review-token' })),
      accessExpiresAt: new Date(Date.now() + 30 * 60_000),
      refreshExpiresAt: new Date(Date.now() + 24 * 60 * 60_000),
    });
    await request(app.getHttpServer())
      .post('/internal/moderation/listings/queue/read')
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: second.credential, csrfToken: second.csrfToken, origin: 'http://localhost:3000' })
      .expect(200);

    const firstCommand = { testData: true, listingVersion: '1', decision: 'APPROVED',
      reason: 'First reviewer approved content' };
    const secondCommand = { testData: true, listingVersion: '1', decision: 'REJECTED',
      reason: 'Second reviewer rejected content' };
    const results = await Promise.all([
      request(app.getHttpServer()).post(`/internal/moderation/listings/${listingId}/review`)
        .set('x-internal-service-credential', serviceCredential)
        .send({ credential: privilegedCredential, csrfToken: privilegedCsrf,
          origin: 'http://localhost:3000', idempotencyKey: randomUUID(), command: firstCommand }),
      request(app.getHttpServer()).post(`/internal/moderation/listings/${listingId}/review`)
        .set('x-internal-service-credential', serviceCredential)
        .send({ credential: second.credential, csrfToken: second.csrfToken,
          origin: 'http://localhost:3000', idempotencyKey: randomUUID(), command: secondCommand }),
    ]);
    expect(results.map(result => result.status).sort()).toEqual([200, 409]);
    const [stored] = await db.query('SELECT decision FROM moderation.listing_reviews WHERE listing_id=$1', [listingId]);
    expect(results.find(result => result.status === 200)?.body.decision).toBe(stored.decision);
    expect(await db.query("SELECT count(*)::int AS count FROM integration.outbox_events WHERE event_type='listing.reviewed.v1' AND aggregate_id=$1",
      [listingId])).toEqual([{ count: 1 }]);
  });

  it('suspends a published listing through the production route and writes a durable auction handoff', async () => {
    const listingId = randomUUID();
    await seedPublishedListing(listingId, reviewSellerProfileId, ordinaryUserId);
    const idempotencyKey = randomUUID();
    const command = { testData: true, reason: '  Fixture listing requires a safety review  ' };

    const response = await request(app.getHttpServer())
      .post(`/internal/moderation/listings/${listingId}/suspend`)
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: adminCredential, csrfToken: adminCsrf,
        origin: 'http://localhost:3000', idempotencyKey, command })
      .expect(200)
      .expect('Cache-Control', 'no-store');
    expect(response.body).toEqual({ listingId, status: 'SUSPENDED', version: '2', auctionHandoff: 'PENDING' });
    expect(await db.query('SELECT status,version::text AS version FROM listing.listings WHERE id=$1', [listingId]))
      .toEqual([{ status: 'SUSPENDED', version: '2' }]);
    expect(await db.query("SELECT action,reason,before_data,after_data FROM integration.audit_logs WHERE action='listing.suspended' AND resource_id=$1",
      [listingId])).toEqual([{ action: 'listing.suspended', reason: 'Fixture listing requires a safety review',
        before_data: { status: 'PUBLISHED', version: '1' }, after_data: { status: 'SUSPENDED', version: '2' } }]);
    const suspensionEvents = await db.query("SELECT aggregate_version::text AS aggregate_version,event_type,schema_version,payload FROM integration.outbox_events WHERE event_type='listing.suspended.v1' AND aggregate_id=$1",
      [listingId]);
    expect(suspensionEvents).toEqual([{ aggregate_version: '2', event_type: 'listing.suspended.v1', schema_version: 1,
        payload: { listingId, listingVersion: '1', status: 'SUSPENDED',
          auctionHandoff: 'REVIEW_REQUIRED', testData: true } }]);
    expectPayloadMatchesEventSchema('listing-suspended.v1.schema.json', suspensionEvents[0].payload);
    expect(JSON.stringify((await db.query("SELECT payload FROM integration.outbox_events WHERE event_type='listing.suspended.v1' AND aggregate_id=$1",
      [listingId])))).not.toMatch(/reason|contact|email|phone/i);

    const replay = await request(app.getHttpServer())
      .post(`/internal/moderation/listings/${listingId}/suspend`)
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: adminCredential, csrfToken: adminCsrf,
        origin: 'http://localhost:3000', idempotencyKey, command })
      .expect(200);
    expect(replay.body).toEqual(response.body);
    await request(app.getHttpServer())
      .post(`/internal/moderation/listings/${listingId}/suspend`)
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: adminCredential, csrfToken: adminCsrf,
        origin: 'http://localhost:3000', idempotencyKey,
        command: { ...command, reason: 'Different reason for suspending listing' } })
      .expect(409);
    expect(await db.query("SELECT count(*)::int AS count FROM integration.audit_logs WHERE action='listing.suspended' AND resource_id=$1", [listingId]))
      .toEqual([{ count: 1 }]);
    expect(await db.query("SELECT count(*)::int AS count FROM integration.outbox_events WHERE event_type='listing.suspended.v1' AND aggregate_id=$1", [listingId]))
      .toEqual([{ count: 1 }]);

    await request(app.getHttpServer())
      .post(`/internal/moderation/listings/${randomUUID()}/suspend`)
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: adminCredential, csrfToken: adminCsrf, origin: 'http://localhost:3000',
        idempotencyKey: randomUUID(), command: { testData: true, reason: 'too short' } })
      .expect(400);
    await request(app.getHttpServer())
      .post(`/internal/moderation/listings/${listingId}/suspend`)
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: ordinaryCredential, csrfToken: ordinaryCsrf, origin: 'http://localhost:3000',
        idempotencyKey: randomUUID(), command: { testData: true, reason: 'A moderator is not an admin' } })
      .expect(403);

    const contract = load(readFileSync(join(__dirname, '../../../packages/contracts/internal-openapi.yaml'), 'utf8')) as InternalContract;
    const route = contract.paths['/internal/moderation/listings/{listingId}/suspend']?.post;
    expect(route?.operationId).toBe('suspendInternalListing');
    expect(route?.requestBody.content['application/json'].schema).toEqual({
      $ref: '#/components/schemas/InternalListingSuspensionCommand',
    });
    expect(route?.responses['200']?.headers?.['Cache-Control']?.schema).toEqual({ type: 'string', const: 'no-store' });
    expect(route?.responses['200']?.content?.['application/json']?.schema).toEqual({
      $ref: '#/components/schemas/ListingSuspensionResult',
    });
    for (const status of ['400', '401', '403', '409', '503']) {
      expect(route?.responses[status]).toEqual({ $ref: '#/components/responses/SafeError' });
    }
    expect(Object.keys(response.body).sort()).toEqual(
      [...(contract.components.schemas.ListingSuspensionResult as { required: string[] }).required].sort(),
    );
  });

  it('rejects suspension unless the authoritative listing is PUBLISHED', async () => {
    const listingId = randomUUID();
    await seedPendingReviewListing(listingId, 'Pending listing cannot be suspended');
    await request(app.getHttpServer())
      .post(`/internal/moderation/listings/${listingId}/suspend`)
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: adminCredential, csrfToken: adminCsrf, origin: 'http://localhost:3000',
        idempotencyKey: randomUUID(), command: { testData: true, reason: 'This is a moderation reason' } })
      .expect(409);
    expect(await db.query('SELECT status,version::text AS version FROM listing.listings WHERE id=$1', [listingId]))
      .toEqual([{ status: 'PENDING_REVIEW', version: '1' }]);
    expect(await db.query("SELECT count(*)::int AS count FROM integration.audit_logs WHERE action='listing.suspended' AND resource_id=$1", [listingId]))
      .toEqual([{ count: 0 }]);
  });

  it('rolls back listing suspension, audit, outbox and idempotency when the handoff insert fails', async () => {
    const listingId = randomUUID();
    await seedPublishedListing(listingId, reviewSellerProfileId, ordinaryUserId);
    const idempotencyKey = randomUUID();
    await db.query(`CREATE FUNCTION integration.reject_listing_suspension_event_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.event_type='listing.suspended.v1' THEN RAISE EXCEPTION 'fixture suspension outbox unavailable'; END IF; RETURN NEW; END $$`);
    await db.query(`CREATE TRIGGER reject_listing_suspension_event_fixture BEFORE INSERT ON integration.outbox_events
      FOR EACH ROW EXECUTE FUNCTION integration.reject_listing_suspension_event_fixture()`);
    try {
      const response = await request(app.getHttpServer())
        .post(`/internal/moderation/listings/${listingId}/suspend`)
        .set('x-internal-service-credential', serviceCredential)
        .send({ credential: adminCredential, csrfToken: adminCsrf, origin: 'http://localhost:3000',
          idempotencyKey, command: { testData: true, reason: 'Outbox rollback must preserve publication' } })
        .expect(500);
      expect(response.body).toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(await db.query('SELECT status,version::text AS version FROM listing.listings WHERE id=$1', [listingId]))
        .toEqual([{ status: 'PUBLISHED', version: '1' }]);
      expect(await db.query("SELECT count(*)::int AS count FROM integration.audit_logs WHERE action='listing.suspended' AND resource_id=$1", [listingId]))
        .toEqual([{ count: 0 }]);
      expect(await db.query('SELECT count(*)::int AS count FROM integration.outbox_events WHERE aggregate_id=$1', [listingId]))
        .toEqual([{ count: 0 }]);
      expect(await db.query("SELECT count(*)::int AS count FROM integration.command_idempotency WHERE operation='listing.suspend' AND idempotency_key=$1", [idempotencyKey]))
        .toEqual([{ count: 0 }]);
    } finally {
      await db.query('DROP TRIGGER reject_listing_suspension_event_fixture ON integration.outbox_events');
      await db.query('DROP FUNCTION integration.reject_listing_suspension_event_fixture()');
    }
    await request(app.getHttpServer())
      .post(`/internal/moderation/listings/${listingId}/suspend`)
      .set('x-internal-service-credential', serviceCredential)
      .send({ credential: adminCredential, csrfToken: adminCsrf, origin: 'http://localhost:3000',
        idempotencyKey, command: { testData: true, reason: 'Outbox rollback must preserve publication' } })
      .expect(200);
  });

  it('serializes competing suspend commands into one listing transition and one handoff event', async () => {
    const listingId = randomUUID();
    await seedPublishedListing(listingId, reviewSellerProfileId, ordinaryUserId);
    const results = await Promise.all([
      request(app.getHttpServer()).post(`/internal/moderation/listings/${listingId}/suspend`)
        .set('x-internal-service-credential', serviceCredential)
        .send({ credential: adminCredential, csrfToken: adminCsrf, origin: 'http://localhost:3000',
          idempotencyKey: randomUUID(), command: { testData: true, reason: 'First suspension command is valid' } }),
      request(app.getHttpServer()).post(`/internal/moderation/listings/${listingId}/suspend`)
        .set('x-internal-service-credential', serviceCredential)
        .send({ credential: adminCredential, csrfToken: adminCsrf, origin: 'http://localhost:3000',
          idempotencyKey: randomUUID(), command: { testData: true, reason: 'Second suspension command is valid' } }),
    ]);
    expect(results.map(result => result.status).sort()).toEqual([200, 409]);
    expect(await db.query('SELECT status,version::text AS version FROM listing.listings WHERE id=$1', [listingId]))
      .toEqual([{ status: 'SUSPENDED', version: '2' }]);
    expect(await db.query("SELECT count(*)::int AS count FROM integration.audit_logs WHERE action='listing.suspended' AND resource_id=$1", [listingId]))
      .toEqual([{ count: 1 }]);
    expect(await db.query("SELECT count(*)::int AS count FROM integration.outbox_events WHERE event_type='listing.suspended.v1' AND aggregate_id=$1", [listingId]))
      .toEqual([{ count: 1 }]);
  });
});
