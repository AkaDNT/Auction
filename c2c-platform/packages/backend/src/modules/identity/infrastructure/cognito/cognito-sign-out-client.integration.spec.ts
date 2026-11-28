import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CognitoSignOutClient, type CognitoSignOutConfig } from './cognito-sign-out-client';

describe('Cognito sign-out SDK transport', () => {
  let server: Server;
  let client: CognitoSignOutClient;
  let status: number;
  let reset: boolean;
  let profileDirectory: string;
  let requests: Array<{ target: string | undefined; authorization: string | undefined; body: unknown }>;
  const originalEnvironment = new Map<string, string | undefined>();
  beforeAll(async () => {
    server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      requests.push({ target: request.headers['x-amz-target'] as string | undefined,
        authorization: request.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) });
      if (reset) { request.socket.destroy(); return; }
      response.writeHead(status, { 'Content-Type': 'application/x-amz-json-1.1' });
      response.end(status === 200 ? '{}' : JSON.stringify({ __type: 'InternalErrorException', message: 'fixture sensitive data' }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  });
  beforeEach(() => {
    requests = []; status = 200; reset = false;
    client = new CognitoSignOutClient({ region: 'ap-southeast-1', userPoolId: 'ap-southeast-1_fixture',
      clientId: 'fixtureclient', deploymentMode: 'local', endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  });
  afterEach(() => { client.destroy(); });
  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (profileDirectory) await rm(profileDirectory, { recursive: true, force: true });
    for (const [name, value] of originalEnvironment) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  it('serializes a SigV4 admin request using the supplied verified username, not a subject guess', async () => {
    expect(await client.globalSignOut('Google_fixture-user')).toBe('SUCCEEDED');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ target: 'AWSCognitoIdentityProviderService.AdminUserGlobalSignOut',
      authorization: expect.stringContaining('AWS4-HMAC-SHA256 '),
      body: { UserPoolId: 'ap-southeast-1_fixture', Username: 'Google_fixture-user' } });
  });
  it('sends current-session revocation for exactly its refresh token and configured client', async () => {
    expect(await client.revokeRefreshToken('fixture-refresh-family')).toBe('SUCCEEDED');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ target: 'AWSCognitoIdentityProviderService.RevokeToken',
      body: { ClientId: 'fixtureclient', Token: 'fixture-refresh-family' } });
  });
  it.each(['SERVER_ERROR', 'CONNECTION_RESET'])('returns unknown and never retries %s automatically', async failure => {
    status = 500; reset = failure === 'CONNECTION_RESET';
    expect(await client.globalSignOut('Google_fixture-user')).toBe('UNKNOWN');
    expect(requests).toHaveLength(1);
  });
  it('rejects a custom production endpoint before a network call', () => {
    expect(() => new CognitoSignOutClient({ region: 'ap-southeast-1', userPoolId: 'ap-southeast-1_fixture',
      clientId: 'fixtureclient', deploymentMode: 'production', endpoint: 'http://127.0.0.1:9999' } as
      unknown as CognitoSignOutConfig)).toThrow();
    expect(requests).toHaveLength(0);
  });
  it('constructs the live Cognito transport in sandbox mode without a custom endpoint', () => {
    const sandbox = new CognitoSignOutClient({ region: 'ap-southeast-1', userPoolId: 'ap-southeast-1_fixture',
      clientId: 'fixtureclient', deploymentMode: 'sandbox', awsProfile: 'sandbox-test',
      awsMfaSerial: 'arn:aws:iam::955075461109:mfa/fixture' });
    expect(sandbox).toBeInstanceOf(CognitoSignOutClient);
    sandbox.destroy();
    expect(() => new CognitoSignOutClient({ region: 'ap-southeast-1', userPoolId: 'ap-southeast-1_fixture',
      clientId: 'fixtureclient', deploymentMode: 'sandbox', awsProfile: 'sandbox-test',
      awsMfaSerial: 'arn:aws:iam::955075461109:mfa/fixture', endpoint: 'http://127.0.0.1:9999' } as
      unknown as CognitoSignOutConfig)).toThrow();
  });

  it('resolves sandbox credentials from the explicitly configured AWS profile', async () => {
    profileDirectory = await mkdtemp(path.join(tmpdir(), 'auction-cognito-profile-'));
    for (const name of ['AWS_PROFILE', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
      'AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_EC2_METADATA_DISABLED']) {
      originalEnvironment.set(name, process.env[name]);
      delete process.env[name];
    }
    const configPath = path.join(profileDirectory, 'config');
    const credentialsPath = path.join(profileDirectory, 'credentials');
    process.env.AWS_CONFIG_FILE = configPath;
    process.env.AWS_SHARED_CREDENTIALS_FILE = credentialsPath;
    process.env.AWS_EC2_METADATA_DISABLED = 'true';
    await writeFile(configPath, '[default]\nregion = ap-southeast-1\n[profile sandbox-test]\nregion = ap-southeast-1\n');
    await writeFile(credentialsPath, [
      '[default]', 'aws_access_key_id = AKIDDEFAULT000000000', 'aws_secret_access_key = default-fixture-secret',
      '', '[sandbox-test]', 'aws_access_key_id = AKIDSELECTED00000000',
      'aws_secret_access_key = selected-fixture-secret', '',
    ].join('\n'));

    const sandbox = new CognitoSignOutClient({ region: 'ap-southeast-1', userPoolId: 'ap-southeast-1_fixture',
      clientId: 'fixtureclient', deploymentMode: 'sandbox', awsProfile: 'sandbox-test',
      awsMfaSerial: 'arn:aws:iam::955075461109:mfa/fixture' });
    try {
      const sdkClient = (sandbox as unknown as { client: { config: { credentials: () => Promise<{ accessKeyId: string }> } } }).client;
      await expect(sdkClient.config.credentials()).resolves.toMatchObject({ accessKeyId: 'AKIDSELECTED00000000' });
    } finally {
      sandbox.destroy();
    }
  });
});
