import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DataSource } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { CreateUserSession } from '../database/create-user-session';
import { RequestProviderSignOut } from '../database/request-provider-sign-out';
import { ProviderSignOutDelivery } from '../database/provider-sign-out-delivery';
import { ReadSignOutBundle } from '../database/read-sign-out-bundle';
import { LocalTokenCipher } from '../crypto/local-token-cipher';
import { CognitoSignOutClient } from './cognito-sign-out-client';
import { DeliverProviderSignOut } from './deliver-provider-sign-out';
import { DispatchProviderSignOuts } from './dispatch-provider-sign-outs';
import { runLocalSignOuts } from './run-local-sign-outs';
import * as credentialIni from '@aws-sdk/credential-provider-ini';
import { KMSClient } from '@aws-sdk/client-kms';
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { IdentityTokenCipherProvider } from '../crypto/identity-token-cipher.provider';

jest.mock('@aws-sdk/credential-provider-ini', () => {
  const actual = jest.requireActual('@aws-sdk/credential-provider-ini');
  return { ...actual, fromIni: jest.fn(actual.fromIni) };
});

describe('Provider sign-out production delivery composition', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  let server: Server;
  let client: CognitoSignOutClient;
  let service: DeliverProviderSignOut;
  let creator: CreateUserSession;
  let requests: unknown[];
  let status: number;
  let activeUser: string;
  let lockWasFree: boolean;
  const localKey = randomBytes(32);
  const issuer = 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture';
  const csrf = randomBytes(32).toString('base64url');
  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
    const uow = new TypeOrmUnitOfWork(db);
    const cipher = new LocalTokenCipher(new Map([[1, localKey]]), 1, 'local');
    creator = new CreateUserSession(uow, cipher);
    server = createServer(async (request, response) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        requests.push(JSON.parse(Buffer.concat(chunks).toString()));
        await uow.execute(async manager => {
          await manager.query('SELECT id FROM identity.users WHERE id = $1 FOR NO KEY UPDATE NOWAIT', [activeUser]);
          lockWasFree = true;
        });
        response.writeHead(status, { 'Content-Type': 'application/x-amz-json-1.1' })
          .end(status === 200 ? '{}' : JSON.stringify({ __type: 'InternalErrorException' }));
      } catch { response.writeHead(500).end('{}'); }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    client = new CognitoSignOutClient({ region: 'ap-southeast-1', userPoolId: 'ap-southeast-1_fixture',
      clientId: 'fixtureclient', deploymentMode: 'local', endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    service = new DeliverProviderSignOut(new ProviderSignOutDelivery(uow), new ReadSignOutBundle(uow, cipher), client, issuer);
  });
  beforeEach(() => { requests = []; status = 200; lockWasFree = false; });
  afterAll(async () => {
    client?.destroy();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    await dispose();
  });
  async function operation(scope: 'CURRENT' | 'ALL', username: string | undefined = 'Google_fixture-user') {
    activeUser = randomUUID();
    const subject = randomUUID();
    await db.query('INSERT INTO identity.users (id) VALUES ($1)', [activeUser]);
    await db.query(`INSERT INTO identity.user_identities (id, user_id, provider, provider_subject)
      VALUES ($1, $2, $3, $4)`, [randomUUID(), activeUser, issuer, subject]);
    const credential = await creator.execute(activeUser, Buffer.from(JSON.stringify({ schemaVersion: 1,
      provider: issuer, subject, accessToken: 'fixture-access', idToken: 'fixture-id',
      refreshToken: 'fixture-family', ...(username === '' ? {} : { providerUsername: username }) })),
    new Date(Date.now() + 86400000), undefined, undefined, csrf);
    return new RequestProviderSignOut(new TypeOrmUnitOfWork(db), 'http://localhost:3000')
      .execute(credential, 'http://localhost:3000', csrf, scope);
  }
  it('delivers once outside DB account locks and persists global completion without reopening old sessions', async () => {
    const op = await operation('ALL');
    const outcomes = await Promise.all([service.execute(op.operationId), service.execute(op.operationId)]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(requests).toEqual([{ UserPoolId: 'ap-southeast-1_fixture', Username: 'Google_fixture-user' }]);
    expect(lockWasFree).toBe(true);
    expect(await service.execute(op.operationId)).toBe(false);
    expect(requests).toHaveLength(1);
    expect(await db.query('SELECT status FROM identity.provider_sign_out_operations WHERE id = $1', [op.operationId]))
      .toEqual([{ status: 'COMPLETED' }]);
    expect(await db.query('SELECT revoked_at IS NOT NULL AS revoked FROM identity.sessions WHERE user_id = $1', [activeUser]))
      .toEqual([{ revoked: true }]);
  });
  it('delivers only the captured refresh family for CURRENT scope', async () => {
    const op = await operation('CURRENT');
    expect(await service.execute(op.operationId)).toBe(true);
    expect(requests).toEqual([{ ClientId: 'fixtureclient', Token: 'fixture-family' }]);
  });
  it('finishes credential preparation before claiming a delivery lease', async () => {
    const op = await operation('ALL');
    const uow = new TypeOrmUnitOfWork(db);
    const prepare = async () => {
      expect(await db.query('SELECT status, attempt_count FROM identity.provider_sign_out_operations WHERE id=$1', [op.operationId]))
        .toEqual([{ status: 'PENDING', attempt_count: 0 }]);
      throw new Error('Credential preparation unavailable');
    };
    const delivery = new DeliverProviderSignOut(new ProviderSignOutDelivery(uow),
      new ReadSignOutBundle(uow, new LocalTokenCipher(new Map([[1, localKey]]), 1, 'local')),
      client, issuer, prepare);
    await expect(delivery.execute(op.operationId)).rejects.toThrow('Credential preparation unavailable');
    expect(requests).toHaveLength(0);
    expect(await db.query('SELECT status, attempt_count FROM identity.provider_sign_out_operations WHERE id=$1', [op.operationId]))
      .toEqual([{ status: 'PENDING', attempt_count: 0 }]);
    // Leave this test's pending operation out of subsequent discovery scenarios.
    expect(await service.execute(op.operationId)).toBe(true);
  });
  it('persists review on provider failure and does not issue a second global request', async () => {
    const op = await operation('ALL'); status = 500;
    expect(await service.execute(op.operationId)).toBe(false);
    expect(await service.execute(op.operationId)).toBe(false);
    expect(requests).toHaveLength(1);
    expect(await db.query('SELECT status FROM identity.provider_sign_out_operations WHERE id = $1', [op.operationId]))
      .toEqual([{ status: 'REVIEW_REQUIRED' }]);
  });
  it('refuses legacy missing target instead of guessing a username from subject', async () => {
    const op = await operation('ALL', '');
    expect(await service.execute(op.operationId)).toBe(false);
    expect(requests).toHaveLength(0);
    expect(await db.query('SELECT status FROM identity.provider_sign_out_operations WHERE id = $1', [op.operationId]))
      .toEqual([{ status: 'REVIEW_REQUIRED' }]);
  });
  it('discovers persisted pending work with a new dispatcher instance and bounds each batch', async () => {
    const first = await operation('CURRENT');
    const second = await operation('CURRENT');
    const dispatcher = new DispatchProviderSignOuts(new TypeOrmUnitOfWork(db), service);
    expect(await dispatcher.execute(1)).toEqual({ examined: 1, completed: 1 });
    expect(requests).toHaveLength(1);
    const restarted = new DispatchProviderSignOuts(new TypeOrmUnitOfWork(db), service);
    expect(await restarted.execute(1)).toEqual({ examined: 1, completed: 1 });
    expect(await restarted.execute(1)).toEqual({ examined: 0, completed: 0 });
    expect(await db.query('SELECT status FROM identity.provider_sign_out_operations WHERE id IN ($1, $2)', [first.operationId, second.operationId]))
      .toEqual([{ status: 'COMPLETED' }, { status: 'COMPLETED' }]);
    expect(requests).toHaveLength(2);
  });
  it('discovers an abandoned lease and moves it to review without sending again', async () => {
    const op = await operation('ALL');
    const ledger = new ProviderSignOutDelivery(new TypeOrmUnitOfWork(db));
    await ledger.claim(op.operationId);
    await db.query(`UPDATE identity.provider_sign_out_operations SET lease_until = clock_timestamp() - interval '1 second' WHERE id = $1`, [op.operationId]);
    expect(await new DispatchProviderSignOuts(new TypeOrmUnitOfWork(db), service).execute(1))
      .toEqual({ examined: 1, completed: 0 });
    expect(requests).toHaveLength(0);
    expect(await db.query('SELECT status FROM identity.provider_sign_out_operations WHERE id = $1', [op.operationId]))
      .toEqual([{ status: 'REVIEW_REQUIRED' }]);
  });
  it('runs the local operational entrypoint through its actual configured DB/cipher/SDK factory', async () => {
    const op = await operation('CURRENT');
    const env: NodeJS.ProcessEnv = { ...process.env, IDENTITY_MODE: 'local',
      DATABASE_URL: (db.options as { url: string }).url, IDENTITY_LOCAL_KEY: localKey.toString('base64'),
      COGNITO_ISSUER: issuer, COGNITO_CLIENT_ID: 'fixtureclient',
      COGNITO_SIGN_OUT_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
    expect(await runLocalSignOuts(env)).toEqual({ examined: 1, completed: 1 });
    expect(requests).toEqual([{ ClientId: 'fixtureclient', Token: 'fixture-family' }]);
    expect(await db.query('SELECT status FROM identity.provider_sign_out_operations WHERE id = $1', [op.operationId]))
      .toEqual([{ status: 'COMPLETED' }]);
    await expect(runLocalSignOuts({ ...env, IDENTITY_MODE: 'production' })).rejects.toThrow('disabled');
    await expect(runLocalSignOuts({ ...env, COGNITO_SIGN_OUT_ENDPOINT: 'https://provider.example.test' }))
      .rejects.toThrow('loopback');
  });
  it('shares prepared credentials across KMS and Cognito in the configured sandbox worker', async () => {
    const env: NodeJS.ProcessEnv = {
      DATABASE_URL: (db.options as { url: string }).url, IDENTITY_MODE: 'sandbox',
      AWS_REGION: 'ap-southeast-1', IDENTITY_AWS_PROFILE: 'fixture-profile',
      IDENTITY_AWS_MFA_SERIAL: 'arn:aws:iam::955075461109:mfa/fixture',
      IDENTITY_KMS_ROLE_ARN: 'arn:aws:iam::955075461109:role/auction/auction-c2c-sandbox-identity-provider-verification',
      IDENTITY_KMS_KEY_ID: 'arn:aws:kms:ap-southeast-1:955075461109:key/00000000-0000-0000-0000-000000000001',
      COGNITO_ISSUER: issuer, COGNITO_CLIENT_ID: 'fixtureclient',
    };
    const resolution = jest.fn(async () => ({ accessKeyId: 'FIXTURE', secretAccessKey: 'fixture',
      expiration: new Date(Date.now() + 3_600_000) }));
    const ini = jest.mocked(credentialIni.fromIni).mockReturnValue(resolution);
    const key = randomBytes(32);
    const kms = jest.spyOn(KMSClient.prototype, 'send').mockImplementation(async function (this: KMSClient) {
      await this.config.credentials();
      return { Plaintext: Buffer.from(key), CiphertextBlob: Buffer.from('encrypted-key-fixture') };
    });
    const cognito = jest.spyOn(CognitoIdentityProviderClient.prototype, 'send').mockImplementation(async function (this: CognitoIdentityProviderClient) {
      await this.config.credentials();
      return {};
    });
    const originalCreator = creator;
    const cipher = new IdentityTokenCipherProvider(env);
    try {
      creator = new CreateUserSession(new TypeOrmUnitOfWork(db), cipher);
      const op = await operation('ALL');
      resolution.mockClear();
      expect(await runLocalSignOuts(env)).toEqual({ examined: 1, completed: 1 });
      expect(resolution).toHaveBeenCalledTimes(1);
      expect(cognito).toHaveBeenCalledTimes(1);
      expect(await db.query('SELECT status FROM identity.provider_sign_out_operations WHERE id=$1', [op.operationId]))
        .toEqual([{ status: 'COMPLETED' }]);
    } finally {
      creator = originalCreator;
      await cipher.onApplicationShutdown();
      ini.mockImplementation(jest.requireActual('@aws-sdk/credential-provider-ini').fromIni);
      kms.mockRestore(); cognito.mockRestore(); key.fill(0);
    }
  });
  it('keeps the configured watch entrypoint alive until cancellation and closes without resending completed work', async () => {
    const op = await operation('CURRENT');
    const controller = new AbortController();
    let stopped = false;
    const running = runLocalSignOuts({ ...process.env, IDENTITY_MODE: 'local',
      DATABASE_URL: (db.options as { url: string }).url, IDENTITY_LOCAL_KEY: localKey.toString('base64'),
      COGNITO_ISSUER: issuer, COGNITO_CLIENT_ID: 'fixtureclient',
      COGNITO_SIGN_OUT_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }, controller.signal)
      .then(result => { stopped = true; return result; });
    try {
      let completed = false;
      for (let i = 0; i < 100; i++) {
        const [row] = await db.query('SELECT status FROM identity.provider_sign_out_operations WHERE id = $1', [op.operationId]);
        if (row.status === 'COMPLETED') { completed = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(completed).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(stopped).toBe(false);
    } finally { controller.abort(); await running; }
    expect(await running).toEqual({ examined: 1, completed: 1 });
    expect(requests).toHaveLength(1);
  });
});
