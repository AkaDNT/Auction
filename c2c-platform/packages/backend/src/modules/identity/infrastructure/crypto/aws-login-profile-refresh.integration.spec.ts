import { createHash, generateKeyPairSync } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { fromIni } from '@aws-sdk/credential-provider-ini';

const profileName = 'auction-login-refresh-fixture';
const loginSession = 'arn:aws:iam::955075461109:user/local-test-fixture';

describe('AWS SDK aws-login profile refresh integration', () => {
  let directory: string;
  let cacheDirectory: string;
  let server: ReturnType<typeof createServer>;
  let endpoint: string;
  let requestBody: Record<string, unknown> | undefined;
  let dpopHeader: string | undefined;
  const originalEnvironment = new Map<string, string | undefined>();

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'auction-login-refresh-'));
    cacheDirectory = path.join(directory, 'login-cache');
    requestBody = undefined;
    dpopHeader = undefined;
    for (const name of ['AWS_LOGIN_CACHE_DIRECTORY']) {
      originalEnvironment.set(name, process.env[name]);
    }
    process.env.AWS_LOGIN_CACHE_DIRECTORY = cacheDirectory;

    server = createServer((request, response) => {
      void respondToRefresh(request, response);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected the local Sign-In fixture to bind a TCP port.');
    }
    endpoint = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    for (const [name, value] of originalEnvironment) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    originalEnvironment.clear();
    await rm(directory, { recursive: true, force: true });
  });

  it('loads an expiring aws-login cache through fromIni, refreshes it, and persists rotated credentials', async () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    await writeFile(path.join(directory, 'config'), [
      `[profile ${profileName}]`,
      `login_session = ${loginSession}`,
      'region = ap-southeast-1',
      '',
    ].join('\n'));
    await writeFile(path.join(directory, 'credentials'), '');

    const cachePath = path.join(
      cacheDirectory,
      `${createHash('sha256').update(loginSession).digest('hex')}.json`,
    );
    await mkdir(cacheDirectory, { recursive: true });
    await writeFile(cachePath, JSON.stringify({
      accountId: '955075461109',
      clientId: 'local-fixture-client',
      signInRegion: 'ap-southeast-1',
      refreshToken: 'fixture-refresh-token-old',
      dpopKey: privateKey.export({ format: 'pem', type: 'sec1' }).toString(),
      accessToken: {
        accountId: '955075461109',
        accessKeyId: 'ASIAFIXTUREOLD',
        secretAccessKey: 'fixture-old-secret',
        sessionToken: 'fixture-old-session',
        expiresAt: new Date(Date.now() - 1_000).toISOString(),
      },
    }));

    const credentials = await fromIni({
      profile: profileName,
      configFilepath: path.join(directory, 'config'),
      filepath: path.join(directory, 'credentials'),
      clientConfig: { endpoint, region: 'ap-southeast-1' },
    })();

    expect(credentials).toMatchObject({
      accessKeyId: 'ASIAFIXTURENEW',
      secretAccessKey: 'fixture-new-secret',
      sessionToken: 'fixture-new-session',
      accountId: '955075461109',
    });
    expect(requestBody).toEqual({
      clientId: 'local-fixture-client',
      refreshToken: 'fixture-refresh-token-old',
      grantType: 'refresh_token',
    });
    expect(dpopHeader).toEqual(expect.any(String));
    const refreshedCache = JSON.parse(await readFile(cachePath, 'utf8')) as {
      refreshToken: string;
      accessToken: { accessKeyId: string; expiresAt: string };
    };
    expect(refreshedCache.refreshToken).toBe('fixture-refresh-token-new');
    expect(refreshedCache.accessToken.accessKeyId).toBe('ASIAFIXTURENEW');
    expect(new Date(refreshedCache.accessToken.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  async function respondToRefresh(request: IncomingMessage, response: import('node:http').ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    if (request.method !== 'POST' || request.url !== '/v1/token') {
      response.writeHead(404).end();
      return;
    }
    requestBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    const dpop = request.headers.dpop;
    dpopHeader = Array.isArray(dpop) ? dpop[0] : dpop;

    response.writeHead(200, { 'content-type': 'application/x-amz-json-1.0' });
    response.end(JSON.stringify({
      accessToken: {
        accessKeyId: 'ASIAFIXTURENEW',
        secretAccessKey: 'fixture-new-secret',
        sessionToken: 'fixture-new-session',
      },
      tokenType: 'Bearer',
      expiresIn: 900,
      refreshToken: 'fixture-refresh-token-new',
    }));
  }
});
