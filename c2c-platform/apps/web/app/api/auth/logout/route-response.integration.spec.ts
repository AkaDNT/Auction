import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { NextRequest } from 'next/server';
import { POST } from './route';

describe('Logout response boundary with malformed internal HTTP fixtures', () => {
  it.each(['missing commit confirmation', 'extra secret', 'invalid status', 'provider error'])('preserves cookies on %s', async failure => {
    const server = createServer((_request, response) => {
      response.writeHead(failure === 'provider error' ? 503 : 202, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ operationId: randomUUID(), localRevoked: failure !== 'missing commit confirmation',
        status: failure === 'invalid status' ? ['PENDING'] : 'PENDING',
        ...(failure === 'extra secret' ? { refreshToken: 'must-not-leak' } : {}) }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const values = { IDENTITY_MODE: 'local', WEB_ORIGIN: 'http://localhost:3000',
      COGNITO_TOKEN_ENDPOINT: 'http://127.0.0.1:9999/oauth2/token', COGNITO_CLIENT_ID: 'fixture',
      INTERNAL_IDENTITY_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      INTERNAL_SERVICE_CREDENTIAL: randomBytes(32).toString('base64url') };
    const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
    Object.assign(process.env, values);
    try {
      const csrf = randomBytes(32).toString('base64url');
      const response = await POST(new NextRequest(`${values.WEB_ORIGIN}/api/auth/logout`, {
        method: 'POST', headers: { Origin: values.WEB_ORIGIN, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf,
          Cookie: `auction-session-local=${randomBytes(32).toString('base64url')}; auction-csrf-local=${csrf}` },
        body: JSON.stringify({ scope: 'ALL' }) }));
      expect(response.status).toBe(503);
      expect((await response.json()).code).toBe('SERVICE_UNAVAILABLE');
      expect(response.cookies.getAll()).toEqual([]);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('returns a Cognito managed-login logout URL in sandbox mode after local revocation is confirmed', async () => {
    const providerOrigin = 'https://auction-c2c-sandbox-955075461109.auth.ap-southeast-1.amazoncognito.com';
    let internalBody = '';
    const server = createServer(async (request, response) => {
      for await (const chunk of request) internalBody += chunk.toString();
      response.writeHead(202, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ operationId: randomUUID(), localRevoked: true, status: 'PENDING' }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const values = { IDENTITY_MODE: 'sandbox', AWS_REGION: 'ap-southeast-1', WEB_ORIGIN: 'http://localhost:3000',
      COGNITO_TOKEN_ENDPOINT: `${providerOrigin}/oauth2/token`, COGNITO_CLIENT_ID: 'sandbox-client',
      INTERNAL_IDENTITY_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      INTERNAL_SERVICE_CREDENTIAL: randomBytes(32).toString('base64url') };
    const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
    Object.assign(process.env, values);
    try {
      const csrf = randomBytes(32).toString('base64url');
      const response = await POST(new NextRequest(`${values.WEB_ORIGIN}/api/auth/logout`, {
        method: 'POST', headers: { Origin: values.WEB_ORIGIN, 'Content-Type': 'application/json', 'X-CSRF-Token': csrf,
          Cookie: `auction-session-local=${randomBytes(32).toString('base64url')}; auction-csrf-local=${csrf}` },
        body: JSON.stringify({ scope: 'ALL' }) }));
      expect(response.status).toBe(202);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.cookies.get('auction-session-local')?.maxAge).toBe(0);
      const body = await response.json();
      const logoutUrl = new URL(body.providerLogoutUrl);
      expect(logoutUrl.origin).toBe(providerOrigin);
      expect(logoutUrl.pathname).toBe('/logout');
      expect(logoutUrl.searchParams.get('client_id')).toBe('sandbox-client');
      expect(logoutUrl.searchParams.get('logout_uri')).toBe(`${values.WEB_ORIGIN}/`);
      expect(JSON.parse(internalBody)).toMatchObject({ scope: 'ALL', origin: values.WEB_ORIGIN });
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
