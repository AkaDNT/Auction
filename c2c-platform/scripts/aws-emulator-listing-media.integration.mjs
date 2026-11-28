import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import https from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';

import {
  CreateBucketCommand,
  DeleteObjectCommand,
  DeleteBucketCommand,
  GetBucketVersioningCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
  PutBucketNotificationConfigurationCommand,
  PutBucketVersioningCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  SetQueueAttributesCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { Test } from '@nestjs/testing';
import sharp from 'sharp';

import { withAwsEmulator } from './support/aws-emulator-harness.mjs';
import { withPostgresTestDatabase } from './support/postgres-test-harness.mjs';

const image = 'auction-c2c-aws-emulator:1.0.385.1';
const oldCredentials = clearAmbientAwsConfiguration();
let evidence;

try {
  await withAwsEmulator(async ({ endpoint, region, credentials, caPath, metrics }) => {
    assert.equal(new URL(endpoint).hostname, '127.0.0.1', 'Emulator endpoint must be loopback-only.');
    assert.match(credentials.accessKeyId, /^EMULATOR/, 'Only emulator credentials may be used.');
    evidence = { emulatorVersion: '1.0.385', image, ...metrics };

    const ca = await readFile(caPath);
    const uploadAgent = new https.Agent({ ca, keepAlive: false });
    const s3 = new S3Client({ endpoint, region, credentials, requestHandler: createRequestHandler(ca), forcePathStyle: true,
      disableHostPrefix: true, maxAttempts: 1 });
    const sqs = new SQSClient({ endpoint, region, credentials, requestHandler: createRequestHandler(ca), maxAttempts: 1 });
    const suffix = randomUUID().replaceAll('-', '').slice(0, 20);
    const quarantineBucket = `auction-q-${suffix}`;
    const processedBucket = `auction-p-${suffix}`;
    let queueUrl;
    let app;

    try {
      await createVersionedBucket(s3, quarantineBucket);
      await createVersionedBucket(s3, processedBucket);
      ({ QueueUrl: queueUrl } = await sqs.send(new CreateQueueCommand({
        QueueName: `auction-media-${suffix}`,
        Attributes: { VisibilityTimeout: '120', ReceiveMessageWaitTimeSeconds: '1' },
      })));
      assert.ok(queueUrl, 'SQS emulator did not return QueueUrl.');
      const { Attributes: queueConfiguration } = await sqs.send(new GetQueueAttributesCommand({
        QueueUrl: queueUrl,
        AttributeNames: ['QueueArn'],
      }));
      const queueArn = queueConfiguration?.QueueArn;
      assert.ok(queueArn, 'SQS emulator did not return QueueArn.');
      await sqs.send(new SetQueueAttributesCommand({
        QueueUrl: queueUrl,
        Attributes: { Policy: JSON.stringify({
          Version: '2012-10-17',
          Statement: [{
            Sid: 'AllowQuarantineBucketNotifications',
            Effect: 'Allow',
            Principal: { Service: 's3.amazonaws.com' },
            Action: 'sqs:SendMessage',
            Resource: queueArn,
            Condition: {
              ArnLike: { 'aws:SourceArn': `arn:aws:s3:::${quarantineBucket}` },
              StringEquals: { 'aws:SourceAccount': queueArn.split(':')[4] },
            },
          }],
        }) },
      }));
      await s3.send(new PutBucketNotificationConfigurationCommand({
        Bucket: quarantineBucket,
        NotificationConfiguration: {
          QueueConfigurations: [{
            Id: 'listing-media-upload-receipts',
            QueueArn: queueArn,
            Events: ['s3:ObjectCreated:Put'],
            Filter: { Key: { FilterRules: [{ Name: 'prefix', Value: 'uploads/' }] } },
          }],
        },
      }));

      await withPostgresTestDatabase(async (databaseUrl) => {
        const { createPostgresDataSource } = await import(
          '../packages/backend/dist/infrastructure/database/database.config.js'
        );
        const { runMigrationsWithAdvisoryLock } = await import(
          '../packages/backend/dist/infrastructure/database/migration-runner.js'
        );
        const { S3UploadCapabilitySigner } = await import(
          '../packages/backend/dist/modules/listing/infrastructure/storage/s3-upload-capability-signer.js'
        );
        const { AppModule } = await import('../apps/worker/dist/app.module.js');
        const database = createPostgresDataSource({ DATABASE_URL: databaseUrl, DATABASE_POOL_MAX: '5' });
        await database.initialize();
        const previousDatabaseUrl = process.env.DATABASE_URL;

        try {
          await runMigrationsWithAdvisoryLock(database);
          process.env.DATABASE_URL = databaseUrl;
          const fixtures = await seedReservedUpload(database, quarantineBucket);
          const source = await sharp({
            create: { width: 96, height: 48, channels: 3, background: '#336699' },
          }).png().toBuffer();
          const checksumHex = createHash('sha256').update(source).digest('hex');
          await database.query(`UPDATE listing.media_upload_intents
            SET expected_bytes=$2, expected_sha256=$3 WHERE id=$1`,
          [fixtures.intentId, source.length, checksumHex]);

          const signer = new S3UploadCapabilitySigner(
            async () => credentials,
            { endpoint, region, requestHandler: createRequestHandler(ca), forcePathStyle: true,
              disableHostPrefix: true, maxAttempts: 1 },
          );
          const capability = await signer.sign({
            bucket: quarantineBucket,
            key: fixtures.key,
            sizeBytes: source.length,
            contentType: 'image/png',
            sha256: checksumHex,
            expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          });
          const checksumFailure = await putPresignedObject(
            capability,
            Buffer.from('synthetic bytes with the wrong checksum'),
            uploadAgent,
          );
          assert.equal(checksumFailure.statusCode, 400,
            `Checksum mismatch should fail with HTTP 400, received ${checksumFailure.statusCode}.`);
          assert.match(checksumFailure.body, /BadDigest/,
            'Checksum mismatch should be rejected by storage as BadDigest.');
          await assert.rejects(
            s3.send(new HeadObjectCommand({ Bucket: quarantineBucket, Key: fixtures.key })),
            (error) => error?.$metadata?.httpStatusCode === 404,
            'Checksum-rejected upload must not create an object version.',
          );

          const upload = await putPresignedObject(capability, source, uploadAgent);
          assert.equal(upload.statusCode, 200, `Presigned PUT failed with HTTP ${upload.statusCode}.`);
          assert.ok(upload.versionId && upload.versionId !== 'null', 'Versioned upload did not return an object version.');
          const duplicateUpload = await putPresignedObject(capability, source, uploadAgent);
          assert.equal(duplicateUpload.statusCode, 412,
            `Create-only replay should fail with HTTP 412, received ${duplicateUpload.statusCode}.`);
          assert.match(duplicateUpload.body, /PreconditionFailed/,
            'Create-only replay should be rejected by the storage precondition.');
          const storedUpload = await s3.send(new HeadObjectCommand({ Bucket: quarantineBucket, Key: fixtures.key }));
          assert.equal(storedUpload.VersionId, upload.versionId,
            'Create-only replay must not create a replacement version for the intent key.');

          const { createListingMediaS3ClientOptions, createListingMediaSqsClientOptions } = await import(
            '../packages/backend/dist/modules/listing/infrastructure/worker/listing-media-aws-client-options.js'
          );
          const runtimeS3 = new S3Client({ ...createListingMediaS3ClientOptions(region), endpoint, credentials,
            requestHandler: createRequestHandler(ca), forcePathStyle: true, disableHostPrefix: true, maxAttempts: 1 });
          const runtimeSqs = new SQSClient({ ...createListingMediaSqsClientOptions(region), endpoint, credentials,
            requestHandler: createRequestHandler(ca), maxAttempts: 1 });
          const moduleRef = await Test.createTestingModule({
            imports: [AppModule.register({
              enabled: true,
              region,
              quarantineBucket,
              processedBucket,
              receiptQueueUrl: queueUrl,
              pollIntervalMs: 100,
            })],
          })
            .overrideProvider(S3Client).useValue(runtimeS3)
            .overrideProvider(SQSClient).useValue(runtimeSqs)
            .compile();

          try {
            app = moduleRef;
            await moduleRef.init();
            const completed = await waitForProcessing(database, fixtures.intentId, 45_000);
            assert.deepEqual({
              state: completed.asset.state,
              detected_content_type: completed.asset.detected_content_type,
              width: completed.asset.width,
              height: completed.asset.height,
            }, {
              state: 'READY', detected_content_type: 'image/png', width: 96, height: 48,
            });
            assert.equal(completed.job?.state, 'SUCCEEDED');
            assert.equal(completed.intent?.state, 'ADMITTED');
            assert.equal(completed.intent?.source_version_id, upload.versionId);
            assert.deepEqual(completed.variants.map(({ variant }) => variant).sort(), ['DETAIL', 'THUMBNAIL']);
            assert.equal(completed.manifestItems.length, 1);

            for (const variant of completed.variants) {
              const stored = await s3.send(new HeadObjectCommand({
                Bucket: processedBucket, Key: variant.object_key, VersionId: variant.object_version_id,
                ChecksumMode: 'ENABLED',
              }));
              assert.equal(stored.VersionId, variant.object_version_id);
              assert.equal(stored.ChecksumType, 'FULL_OBJECT');
              assert.equal(stored.ChecksumSHA256, Buffer.from(variant.sha256, 'hex').toString('base64'));
              assert.equal(stored.ContentLength, Number(variant.size_bytes));
            }

            const queueAttributes = await waitForQueueEmpty(sqs, queueUrl, 10_000);
            assert.equal(queueAttributes.ApproximateNumberOfMessages, '0');
            assert.equal(queueAttributes.ApproximateNumberOfMessagesNotVisible, '0');

            const cleanupFixture = await seedVersionedCleanupAsset(database, s3, quarantineBucket, processedBucket);
            await waitForAssetState(database, cleanupFixture.assetId, 'DELETED', 10_000);
            await assertVersionMissing(s3, cleanupFixture.sourceBucket, cleanupFixture.sourceKey,
              cleanupFixture.sourceVersionId);
            await assertVersionMissing(s3, cleanupFixture.variantBucket, cleanupFixture.variantKey,
              cleanupFixture.variantVersionId);
            const currentSource = await s3.send(new HeadObjectCommand({
              Bucket: cleanupFixture.sourceBucket, Key: cleanupFixture.sourceKey,
            }));
            const currentVariant = await s3.send(new HeadObjectCommand({
              Bucket: cleanupFixture.variantBucket, Key: cleanupFixture.variantKey,
            }));
            assert.equal(currentSource.VersionId, cleanupFixture.newerSourceVersionId,
              'Cleanup must preserve the newer source version at the same key.');
            assert.equal(currentVariant.VersionId, cleanupFixture.newerVariantVersionId,
              'Cleanup must preserve the newer variant version at the same key.');

            const orphanFixture = await seedCancelledUploadWithVersions(database, s3, quarantineBucket);
            await waitForCancelledUploadCleanup(database, orphanFixture.intentId, 10_000);
            const remainingVersions = await s3.send(new ListObjectVersionsCommand({
              Bucket: quarantineBucket, Prefix: orphanFixture.key,
            }));
            assert.deepEqual([
              ...(remainingVersions.Versions ?? []).filter(version => version.Key === orphanFixture.key),
              ...(remainingVersions.DeleteMarkers ?? []).filter(marker => marker.Key === orphanFixture.key),
            ], [], 'Cancelled orphan cleanup must remove every version and delete marker for the exact intent key.');
            await assert.rejects(
              s3.send(new HeadObjectCommand({ Bucket: quarantineBucket, Key: orphanFixture.key })),
              error => error?.$metadata?.httpStatusCode === 404,
              'No current quarantine object should remain after every orphan version is deleted.',
            );

            process.stdout.write('PASS: native S3 ObjectCreated notification to SQS, production receipt admission, PostgreSQL state, Sharp variants, SQS acknowledgement, asset exact-version cleanup, and cancelled-upload cleanup of every quarantine version/delete marker.\n');
          } finally {
            if (app) {
              await app.close();
              app = undefined;
            } else {
              runtimeS3.destroy();
              runtimeSqs.destroy();
            }
          }
        } finally {
          if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
          else process.env.DATABASE_URL = previousDatabaseUrl;
          if (database.isInitialized) await database.destroy();
        }
      });
    } finally {
      if (app) await app.close();
      if (queueUrl) await sqs.send(new DeleteQueueCommand({ QueueUrl: queueUrl })).catch(() => {});
      await s3.send(new DeleteBucketCommand({ Bucket: quarantineBucket })).catch(() => {});
      await s3.send(new DeleteBucketCommand({ Bucket: processedBucket })).catch(() => {});
      s3.destroy();
      sqs.destroy();
    }
  });
} finally {
  restoreAmbientAwsConfiguration(oldCredentials);
}

process.stdout.write(`AWS Emulator listing media evidence: ${JSON.stringify({
  environmentKind: 'AWS_EMULATOR',
  ...evidence,
  liveAwsCredentialsUsed: false,
  s3ToSqsNotificationConfigurationTested: true,
})}\n`);

async function createVersionedBucket(client, bucket) {
  await client.send(new CreateBucketCommand({ Bucket: bucket }));
  await client.send(new PutBucketVersioningCommand({
    Bucket: bucket,
    VersioningConfiguration: { Status: 'Enabled' },
  }));
  const result = await client.send(new GetBucketVersioningCommand({ Bucket: bucket }));
  assert.equal(result.Status, 'Enabled', `Bucket versioning was not enabled for ${bucket}.`);
}

function putPresignedObject(capability, body, agent) {
  return new Promise((resolve, reject) => {
    const url = new URL(capability.url);
    if (url.protocol !== 'https:' || url.hostname !== '127.0.0.1') {
      return reject(new Error('Presigned upload escaped the loopback HTTPS emulator endpoint.'));
    }
    const request = https.request(url, {
      method: capability.method,
      headers: { ...capability.headers, 'content-length': String(body.length) },
      agent,
      rejectUnauthorized: true,
    }, (response) => {
      const chunks = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => resolve({
        statusCode: response.statusCode,
        versionId: response.headers['x-amz-version-id'] ? decodeURIComponent(response.headers['x-amz-version-id']) : null,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

async function seedReservedUpload(database, bucket) {
  const ownerId = randomUUID();
  const sellerId = randomUUID();
  const listingId = randomUUID();
  const manifestId = randomUUID();
  const intentId = randomUUID();
  const key = `uploads/${intentId}`;
  await database.query('INSERT INTO identity.users(id) VALUES($1)', [ownerId]);
  await database.transaction(async (manager) => {
    await manager.query(`INSERT INTO seller.seller_profiles(id,user_id,current_profile_version,status)
      VALUES($1,$2,1,'APPROVED')`, [sellerId, ownerId]);
    await manager.query(`INSERT INTO seller.seller_profile_versions(seller_id,version,fake_display_name,fake_description)
      VALUES($1,1,'Emulator fixture seller','Synthetic seller for isolated integration test')`, [sellerId]);
  });
  await database.transaction(async (manager) => {
    await manager.query(`INSERT INTO listing.listings(id,seller_id,seller_user_id,current_version,version,status)
      VALUES($1,$2,$3,1,1,'DRAFT')`, [listingId, sellerId, ownerId]);
    await manager.query(`INSERT INTO listing.listing_versions
      (listing_id,version,title,description,category_code,condition_code)
      VALUES($1,1,'Emulator fixture listing','Synthetic media processing fixture','electronics','used-good')`,
    [listingId]);
  });
  await database.query(`INSERT INTO listing.media_manifests
    (id,listing_id,listing_version,owner_user_id,revision,state,is_current)
    VALUES($1,$2,1,$3,1,'DRAFT',true)`, [manifestId, listingId, ownerId]);
  await database.query(`INSERT INTO listing.media_upload_intents
    (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
     quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,expires_at)
    VALUES($1,$2,$3,1,$4,1,$5,$6,1,'image/png',$7,'RESERVED',clock_timestamp()+interval '10 minutes')`,
  [intentId, ownerId, listingId, manifestId, bucket, key, '0'.repeat(64)]);
  return { intentId, key };
}

async function seedVersionedCleanupAsset(database, s3, quarantineBucket, processedBucket) {
  const ownerId = randomUUID();
  const sellerId = randomUUID();
  const listingId = randomUUID();
  const manifestId = randomUUID();
  const intentId = randomUUID();
  const assetId = randomUUID();
  const sourceKey = `cleanup/${intentId}`;
  const variantKey = `cleanup/${assetId}/thumbnail.webp`;
  const sourceBytes = Buffer.from('synthetic cleanup source version');
  const newerSourceBytes = Buffer.from('synthetic newer source version preserved');
  const variantBytes = Buffer.from('synthetic cleanup variant version');
  const newerVariantBytes = Buffer.from('synthetic newer variant version preserved');
  const sourceSha256 = createHash('sha256').update(sourceBytes).digest('hex');
  const variantSha256 = createHash('sha256').update(variantBytes).digest('hex');
  const sourceVersionId = (await s3.send(new PutObjectCommand({
    Bucket: quarantineBucket, Key: sourceKey, Body: sourceBytes, ContentType: 'image/png',
  }))).VersionId;
  const newerSourceVersionId = (await s3.send(new PutObjectCommand({
    Bucket: quarantineBucket, Key: sourceKey, Body: newerSourceBytes, ContentType: 'image/png',
  }))).VersionId;
  const variantVersionId = (await s3.send(new PutObjectCommand({
    Bucket: processedBucket, Key: variantKey, Body: variantBytes, ContentType: 'image/webp',
  }))).VersionId;
  const newerVariantVersionId = (await s3.send(new PutObjectCommand({
    Bucket: processedBucket, Key: variantKey, Body: newerVariantBytes, ContentType: 'image/webp',
  }))).VersionId;
  for (const versionId of [sourceVersionId, newerSourceVersionId, variantVersionId, newerVariantVersionId]) {
    assert.ok(versionId && versionId !== 'null', 'Versioned cleanup fixture requires real emulator version IDs.');
  }
  assert.notEqual(sourceVersionId, newerSourceVersionId);
  assert.notEqual(variantVersionId, newerVariantVersionId);

  await database.query('INSERT INTO identity.users(id) VALUES($1)', [ownerId]);
  await database.transaction(async (manager) => {
    await manager.query(`INSERT INTO seller.seller_profiles(id,user_id,current_profile_version,status)
      VALUES($1,$2,1,'APPROVED')`, [sellerId, ownerId]);
    await manager.query(`INSERT INTO seller.seller_profile_versions(seller_id,version,fake_display_name,fake_description)
      VALUES($1,1,'Cleanup fixture seller','Synthetic seller for isolated cleanup integration')`, [sellerId]);
  });
  await database.transaction(async (manager) => {
    await manager.query(`INSERT INTO listing.listings(id,seller_id,seller_user_id,current_version,version,status)
      VALUES($1,$2,$3,1,1,'DRAFT')`, [listingId, sellerId, ownerId]);
    await manager.query(`INSERT INTO listing.listing_versions
      (listing_id,version,title,description,category_code,condition_code)
      VALUES($1,1,'Cleanup fixture listing','Synthetic unreferenced asset','electronics','used-good')`,
    [listingId]);
  });
  await database.query(`INSERT INTO listing.media_manifests
    (id,listing_id,listing_version,owner_user_id,revision,state,is_current)
    VALUES($1,$2,1,$3,1,'DRAFT',true)`, [manifestId, listingId, ownerId]);
  await database.query(`INSERT INTO listing.media_upload_intents
    (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
     quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,
     state,expires_at,source_version_id,source_sha256,storage_completed_at,admitted_at,processing_deadline)
    VALUES($1,$2,$3,1,$4,1,$5,$6,$7,'image/png',$8,'ADMITTED',clock_timestamp()+interval '10 minutes',
     $9,$8,clock_timestamp(),clock_timestamp(),clock_timestamp()+interval '1 hour')`,
  [intentId, ownerId, listingId, manifestId, quarantineBucket, sourceKey,
    sourceBytes.length, sourceSha256, sourceVersionId]);
  await database.query(`INSERT INTO listing.media_assets
    (id,upload_intent_id,owner_user_id,listing_id,source_bucket,source_key,source_version_id,
     source_sha256,original_bytes,detected_content_type,width,height,processor_version,state,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'image/png',1,1,'emulator-cleanup-fixture','READY',
     clock_timestamp()-interval '25 hours')`,
  [assetId, intentId, ownerId, listingId, quarantineBucket, sourceKey, sourceVersionId,
    sourceSha256, sourceBytes.length]);
  await database.query(`INSERT INTO listing.media_asset_variants
    (id,asset_id,variant,object_bucket,object_key,object_version_id,sha256,size_bytes,width,height)
    VALUES($1,$2,'THUMBNAIL',$3,$4,$5,$6,$7,1,1)`,
  [randomUUID(), assetId, processedBucket, variantKey, variantVersionId, variantSha256, variantBytes.length]);

  return {
    assetId,
    sourceBucket: quarantineBucket,
    sourceKey,
    sourceVersionId,
    newerSourceVersionId,
    variantBucket: processedBucket,
    variantKey,
    variantVersionId,
    newerVariantVersionId,
  };
}

async function seedCancelledUploadWithVersions(database, s3, quarantineBucket) {
  const ownerId = randomUUID();
  const sellerId = randomUUID();
  const listingId = randomUUID();
  const manifestId = randomUUID();
  const intentId = randomUUID();
  const key = `quarantine/${ownerId}/${listingId}/${intentId}`;
  const firstVersion = (await s3.send(new PutObjectCommand({
    Bucket: quarantineBucket, Key: key, Body: Buffer.from('synthetic cancelled first version'),
  }))).VersionId;
  const secondVersion = (await s3.send(new PutObjectCommand({
    Bucket: quarantineBucket, Key: key, Body: Buffer.from('synthetic cancelled second version'),
  }))).VersionId;
  const deleteMarker = (await s3.send(new DeleteObjectCommand({ Bucket: quarantineBucket, Key: key }))).VersionId;
  for (const versionId of [firstVersion, secondVersion, deleteMarker]) {
    assert.ok(versionId && versionId !== 'null', 'Cancelled orphan cleanup requires versioned S3 objects.');
  }
  await database.query('INSERT INTO identity.users(id) VALUES($1)', [ownerId]);
  await database.transaction(async manager => {
    await manager.query(`INSERT INTO seller.seller_profiles(id,user_id,current_profile_version,status)
      VALUES($1,$2,1,'APPROVED')`, [sellerId, ownerId]);
    await manager.query(`INSERT INTO seller.seller_profile_versions(seller_id,version,fake_display_name,fake_description)
      VALUES($1,1,'Cancelled cleanup seller','Synthetic cancelled upload cleanup fixture')`, [sellerId]);
    await manager.query(`INSERT INTO listing.listings(id,seller_id,seller_user_id,current_version,version,status)
      VALUES($1,$2,$3,1,1,'DRAFT')`, [listingId, sellerId, ownerId]);
    await manager.query(`INSERT INTO listing.listing_versions
      (listing_id,version,title,description,category_code,condition_code)
      VALUES($1,1,'Cancelled cleanup listing','Synthetic orphan cleanup fixture','electronics','used-good')`,
    [listingId]);
  });
  await database.query(`INSERT INTO listing.media_manifests
    (id,listing_id,listing_version,owner_user_id,revision,state,is_current)
    VALUES($1,$2,1,$3,1,'DRAFT',true)`, [manifestId, listingId, ownerId]);
  await database.query(`INSERT INTO listing.media_upload_intents
    (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
     quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,
     created_at,expires_at,cancelled_at)
    VALUES($1,$2,$3,1,$4,1,$5,$6,1,'image/png',$7,'CANCELLED',
     clock_timestamp()-interval '26 hours',clock_timestamp()-interval '25 hours 45 minutes',clock_timestamp())`,
  [intentId, ownerId, listingId, manifestId, quarantineBucket, key, 'a'.repeat(64)]);
  return { intentId, key, firstVersion, secondVersion, deleteMarker };
}

async function waitForCancelledUploadCleanup(database, intentId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let completedAt;
  while (Date.now() < deadline) {
    const [row] = await database.query(`SELECT orphan_cleanup_completed_at FROM listing.media_upload_intents
      WHERE id=$1`, [intentId]);
    completedAt = row?.orphan_cleanup_completed_at;
    if (completedAt) return completedAt;
    await delay(50);
  }
  throw new Error(`Timed out waiting for cancelled upload cleanup ${intentId}; completed at: ${completedAt}.`);
}

async function waitForAssetState(database, assetId, expectedState, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let state;
  while (Date.now() < deadline) {
    const [row] = await database.query('SELECT state FROM listing.media_assets WHERE id=$1', [assetId]);
    state = row?.state;
    if (state === expectedState) return;
    await delay(50);
  }
  throw new Error(`Timed out waiting for cleanup asset ${assetId} to reach ${expectedState}; actual state: ${state}.`);
}

async function assertVersionMissing(s3, bucket, key, versionId) {
  await assert.rejects(
    s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId })),
    (error) => error?.$metadata?.httpStatusCode === 404,
    `Deleted exact version ${versionId} should no longer be addressable.`,
  );
}

async function waitForProcessing(database, intentId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = {};
  while (Date.now() < deadline) {
    const [intent] = await database.query(`SELECT state,source_version_id FROM listing.media_upload_intents
      WHERE id=$1`, [intentId]);
    const [asset] = await database.query('SELECT id,state,detected_content_type,width,height FROM listing.media_assets WHERE upload_intent_id=$1',
      [intentId]);
    const [job] = asset ? await database.query('SELECT state FROM listing.media_processing_jobs WHERE intent_id=$1',
      [intentId]) : [];
    const variants = asset ? await database.query(`SELECT variant,object_bucket,object_key,object_version_id,
        trim(sha256) AS sha256,size_bytes::text AS size_bytes
      FROM listing.media_asset_variants WHERE asset_id=$1 ORDER BY variant`, [asset.id]) : [];
    const manifestItems = asset ? await database.query('SELECT id FROM listing.media_manifest_items WHERE asset_id=$1',
      [asset.id]) : [];
    last = { intent, asset, job, variants, manifestItems };
    if (intent?.state === 'ADMITTED' && asset?.state === 'READY' && job?.state === 'SUCCEEDED' && variants.length === 2) {
      return { intent, asset, job, variants, manifestItems };
    }
    if (job?.state === 'TERMINAL_FAILURE') {
      throw new Error(`Production media worker rejected the emulator fixture: ${JSON.stringify(last)}`);
    }
    await delay(100);
  }
  throw new Error(`Timed out waiting for production media processing: ${JSON.stringify(last)}`);
}

function createRequestHandler(ca) {
  return new NodeHttpHandler({
    httpsAgent: new https.Agent({ ca, keepAlive: false }),
    connectionTimeout: 3_000,
    requestTimeout: 15_000,
    socketTimeout: 15_000,
    throwOnRequestTimeout: true,
  });
}

async function waitForQueueEmpty(client, queueUrl, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let attributes;
  while (Date.now() < deadline) {
    ({ Attributes: attributes } = await client.send(new GetQueueAttributesCommand({
      QueueUrl: queueUrl,
      AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
    })));
    if (attributes?.ApproximateNumberOfMessages === '0' &&
        attributes?.ApproximateNumberOfMessagesNotVisible === '0') return attributes;
    await delay(100);
  }
  throw new Error(`Receipt queue still has messages after worker completion: ${JSON.stringify(attributes)}`);
}

function clearAmbientAwsConfiguration() {
  const names = Object.keys(process.env).filter(name => name.startsWith('AWS_'));
  const previous = new Map(names.map(name => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  process.env.AWS_EC2_METADATA_DISABLED = 'true';
  return previous;
}

function restoreAmbientAwsConfiguration(previous) {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('AWS_')) delete process.env[name];
  }
  for (const [name, value] of previous) process.env[name] = value;
}
