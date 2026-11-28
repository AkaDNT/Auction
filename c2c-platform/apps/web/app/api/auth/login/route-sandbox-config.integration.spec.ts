import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { NextRequest } from 'next/server';

import { POST } from './route';

describe('Sandbox login provider origin validation through the registered BFF route', () => {
  it.each([
    {
      endpoint: 'https://auction-c2c-sandbox-955075461109.auth.ap-southeast-1.amazoncognito.com/oauth2/token',
      expectedStatus: 303,
    },
    { endpoint: 'https://auction-fixture.auth.us-east-1.amazoncognito.com/oauth2/token', expectedStatus: 503 },
    { endpoint: 'https://attacker.example/oauth2/token', expectedStatus: 503 },
  ])('accepts only the configured Cognito managed-login origin ($expectedStatus)', async ({ endpoint, expectedStatus }) => {
    const state = randomBytes(32).toString('base64url');
    const provider = new URL(endpoint);
    const authorizationUrl = new URL('/oauth2/authorize', provider);
    authorizationUrl.searchParams.set('state', state);
    let internalCalls = 0;
    const server = createServer((_request, response) => {
      internalCalls += 1;
      response.writeHead(201, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ state, authorizationUrl: authorizationUrl.href }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const values = { IDENTITY_MODE: 'sandbox', AWS_REGION: 'ap-southeast-1', WEB_ORIGIN: 'http://localhost:3000',
      COGNITO_TOKEN_ENDPOINT: endpoint,
      INTERNAL_IDENTITY_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      INTERNAL_SERVICE_CREDENTIAL: randomBytes(32).toString('base64url') };
    const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
    Object.assign(process.env, values);
    try {
      const response = await POST(new NextRequest(`${values.WEB_ORIGIN}/api/auth/login`, {
        method: 'POST', headers: { Origin: values.WEB_ORIGIN },
      }));
      expect(response.status).toBe(expectedStatus);
      if (expectedStatus === 303) {
        expect(response.headers.get('location')).toBe(authorizationUrl.href);
        expect(response.headers.get('cache-control')).toBe('no-store');
      } else {
        expect(response.headers.get('location')).toBeNull();
        expect(response.cookies.getAll()).toEqual([]);
      }
      expect(internalCalls).toBe(expectedStatus === 303 ? 1 : 0);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
