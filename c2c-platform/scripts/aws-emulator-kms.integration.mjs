import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import https from 'node:https';
import { randomUUID } from 'node:crypto';

import {
  CreateKeyCommand,
  KMSClient,
} from '@aws-sdk/client-kms';
import { NodeHttpHandler } from '@smithy/node-http-handler';

import { withAwsEmulator } from './support/aws-emulator-harness.mjs';
import { withPostgresTestDatabase } from './support/postgres-test-harness.mjs';

const providerContext = {
  purpose: 'provider-tokens',
  userId: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
};
let emulatorMetrics;

await withAwsEmulator(async ({ endpoint, region, credentials, caPath, metrics }) => {
  assert.ok(metrics.startupDurationMs > 0, 'AWS Emulator startup duration was not measured.');
  assert.match(metrics.memoryUsage, /\//, 'AWS Emulator memory usage was not measured.');
  assert.match(metrics.cpuPercentage, /%$/, 'AWS Emulator CPU usage was not measured.');
  assert.match(metrics.imageId, /^sha256:/, 'AWS Emulator image ID was not recorded.');
  emulatorMetrics = metrics;
  const { createDeployedTokenCipher } = await import(
    '../packages/backend/dist/index.js'
  );
  const { IdentityTokenCipherFailure } = await import(
    '../packages/backend/dist/modules/identity/application/errors/identity-token-cipher.errors.js'
  );
  const { CreateUserSession } = await import(
    '../packages/backend/dist/modules/identity/infrastructure/database/create-user-session.js'
  );
  const { ReadRefreshBundle } = await import(
    '../packages/backend/dist/modules/identity/infrastructure/database/read-refresh-bundle.js'
  );
  const { TypeOrmUnitOfWork } = await import(
    '../packages/backend/dist/infrastructure/database/unit-of-work.js'
  );
  const { createPostgresDataSource } = await import(
    '../packages/backend/dist/infrastructure/database/database.config.js'
  );
  const { runMigrationsWithAdvisoryLock } = await import(
    '../packages/backend/dist/infrastructure/database/migration-runner.js'
  );
  const ca = await readFile(caPath);
  const kms = new KMSClient({
    endpoint,
    region,
    credentials,
    maxAttempts: 1,
    requestHandler: new NodeHttpHandler({
      httpsAgent: new https.Agent({ ca, keepAlive: false }),
      connectionTimeout: 5_000,
      requestTimeout: 10_000,
      socketTimeout: 10_000,
      throwOnRequestTimeout: true,
    }),
  });

  try {
    const created = await kms.send(new CreateKeyCommand({
      Description: 'Ephemeral Auction C2C emulator integration key',
      KeyUsage: 'ENCRYPT_DECRYPT',
      Origin: 'AWS_KMS',
    }));
    assert.ok(created.KeyMetadata?.KeyId, 'AWS Emulator KMS CreateKey did not return a key ID.');

    const cipher = createDeployedTokenCipher({
      IDENTITY_MODE: 'sandbox',
      AWS_REGION: region,
      IDENTITY_KMS_KEY_ID: created.KeyMetadata.Arn ?? created.KeyMetadata.KeyId,
    }, kms);
    const plaintext = Buffer.from('emulator-provider-token-fixture');
    const encrypted = await cipher.encrypt(plaintext, providerContext);

    assert.equal(encrypted.keyVersion, 2);
    assert.notDeepEqual(encrypted.ciphertext, plaintext);
    assert.deepEqual(await cipher.decrypt(encrypted, providerContext), plaintext);
    await assert.rejects(
      cipher.decrypt(encrypted, { ...providerContext, sessionId: '33333333-3333-4333-8333-333333333333' }),
      (error) => error instanceof IdentityTokenCipherFailure &&
        error.operation === 'decrypt' && error.dependency === 'aws_kms',
    );

    await withPostgresTestDatabase(async (databaseUrl) => {
      const database = createPostgresDataSource({ DATABASE_URL: databaseUrl, DATABASE_POOL_MAX: '3' });
      await database.initialize();
      try {
        await runMigrationsWithAdvisoryLock(database);
        const userId = randomUUID();
        const identityId = randomUUID();
        const bundle = {
          schemaVersion: 1,
          provider: 'emulator-provider',
          subject: 'emulator-subject',
          accessToken: 'emulator-access-token',
          idToken: 'emulator-id-token',
          refreshToken: 'emulator-refresh-token',
        };
        await database.query('INSERT INTO identity.users (id) VALUES ($1)', [userId]);
        await database.query(`INSERT INTO identity.user_identities
          (id, user_id, provider, provider_subject) VALUES ($1, $2, $3, $4)`,
        [identityId, userId, bundle.provider, bundle.subject]);

        const unitOfWork = new TypeOrmUnitOfWork(database);
        await new CreateUserSession(unitOfWork, cipher).execute(
          userId,
          Buffer.from(JSON.stringify(bundle)),
          new Date(Date.now() + 86_400_000),
          new Date(Date.now() + 900_000),
        );
        const [stored] = await database.query(`SELECT s.id, t.encrypted_token_bundle, t.key_version
          FROM identity.sessions s JOIN identity.session_provider_tokens t ON t.session_id = s.id
          WHERE s.user_id = $1`, [userId]);
        assert.ok(stored?.id, 'Production session persistence did not create a session.');
        assert.equal(stored.key_version, 2);
        assert.equal(
          stored.encrypted_token_bundle.includes(Buffer.from(bundle.refreshToken)),
          false,
          'PostgreSQL stored a provider refresh token in plaintext.',
        );
        assert.deepEqual(
          await new ReadRefreshBundle(unitOfWork, cipher).execute(stored.id, userId),
          bundle,
        );
      } finally {
        await database.destroy();
      }
    });
  } finally {
    kms.destroy();
  }
});

process.stdout.write(
  'AWS Emulator KMS contract: PASS (CreateKey, GenerateDataKey, Decrypt, context rejection, PostgreSQL session round-trip).\n',
);
process.stdout.write(`AWS Emulator evidence: ${JSON.stringify({
  environmentKind: 'AWS_EMULATOR',
  ...emulatorMetrics,
})}\n`);
