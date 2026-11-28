import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CognitoRefreshClient } from './cognito-refresh-client';

describe('Cognito refresh HTTP contract', () => {
  let server: Server;
  let endpoint: string;
  let body = '';
  let status = 200;
  let response: unknown;
  beforeAll(async () => {
    server = createServer(async (request, reply) => {
      body = '';
      for await (const chunk of request) body += chunk.toString();
      reply.statusCode = status;
      reply.setHeader('Content-Type', 'application/json');
      reply.end(JSON.stringify(response));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/oauth2/token`;
  });
  beforeEach(() => {
    status = 200;
    response = { access_token: 'fixture-access', id_token: 'fixture-id', refresh_token: 'fixture-rotated', token_type: 'Bearer' };
  });
  afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
  it('posts a form and maps a complete rotation response', async () => {
    await expect(new CognitoRefreshClient(endpoint, 'fixture-client', 'local').refresh('fixture+refresh'))
      .resolves.toEqual({ accessToken: 'fixture-access', idToken: 'fixture-id', refreshToken: 'fixture-rotated' });
    expect(Object.fromEntries(new URLSearchParams(body))).toEqual({
      grant_type: 'refresh_token', client_id: 'fixture-client', refresh_token: 'fixture+refresh',
    });
  });
  it('exchanges authorization code with the server-owned redirect and PKCE verifier', async () => {
    await new CognitoRefreshClient(endpoint, 'fixture-client', 'local')
      .exchangeCode('fixture-code', 'fixture-verifier', 'http://localhost:3000/api/auth/callback');
    expect(Object.fromEntries(new URLSearchParams(body))).toEqual({
      grant_type: 'authorization_code', client_id: 'fixture-client', code: 'fixture-code',
      code_verifier: 'fixture-verifier', redirect_uri: 'http://localhost:3000/api/auth/callback',
    });
  });
  it.each(['http://attacker.example/callback', 'https://user:password@example.test/callback',
    'https://example.test/callback#fragment'])('rejects unsafe redirect configuration', async (redirect) => {
    await expect(new CognitoRefreshClient(endpoint, 'fixture-client', 'local')
      .exchangeCode('fixture-code', 'fixture-verifier', redirect))
      .rejects.toThrow('Authorization code redirect configuration is invalid.');
  });
  it('rejects incomplete rotation responses without exposing provider body', async () => {
    response = { access_token: 'sensitive-provider-value' };
    await expect(new CognitoRefreshClient(endpoint, 'fixture-client', 'local').refresh('fixture'))
      .rejects.toThrow('Provider refresh response is invalid.');
  });
  it('rejects oversized provider responses before mapping tokens', async () => {
    response = { access_token: 'x'.repeat(200000), id_token: 'fixture-id',
      refresh_token: 'fixture-refresh', token_type: 'Bearer' };
    await expect(new CognitoRefreshClient(endpoint, 'fixture-client', 'local').refresh('fixture'))
      .rejects.toThrow('Provider refresh response is invalid.');
  });
});
