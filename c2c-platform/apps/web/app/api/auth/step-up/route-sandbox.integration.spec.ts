import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { NextRequest } from 'next/server';

import { POST } from './route';

describe('Sandbox step-up redirect through the registered BFF route', () => {
  it('redirects to the configured Cognito managed-login origin and binds the browser attempt cookie', async () => {
    const providerOrigin = 'https://auction-c2c-sandbox-955075461109.auth.ap-southeast-1.amazoncognito.com';
    const state = randomBytes(32).toString('base64url');
    const authorizationUrl = new URL('/oauth2/authorize', providerOrigin);
    authorizationUrl.searchParams.set('state', state);
    authorizationUrl.searchParams.set('redirect_uri', 'http://localhost:3000/api/auth/step-up/callback');
    let internalHeaders: Record<string, string> = {};
    let internalBody: Record<string, unknown> = {};
    const server = createServer(async (request, response) => {
      internalHeaders = request.headers as Record<string, string>;
      let body = '';
      for await (const chunk of request) body += chunk.toString();
      internalBody = JSON.parse(body) as Record<string, unknown>;
      response.writeHead(201, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ state, authorizationUrl: authorizationUrl.href }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const values = { IDENTITY_MODE: 'sandbox', AWS_REGION: 'ap-southeast-1', WEB_ORIGIN: 'http://localhost:3000',
      COGNITO_TOKEN_ENDPOINT: `${providerOrigin}/oauth2/token`,
      INTERNAL_IDENTITY_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      INTERNAL_SERVICE_CREDENTIAL: randomBytes(32).toString('base64url') };
    const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
    Object.assign(process.env, values);
    try {
      const credential = randomBytes(32).toString('base64url');
      const csrf = randomBytes(32).toString('base64url');
      const response = await POST(new NextRequest(`${values.WEB_ORIGIN}/api/auth/step-up`, {
        method: 'POST', headers: { Origin: values.WEB_ORIGIN, 'Sec-Fetch-Site': 'same-origin',
          'X-CSRF-Token': csrf,
          Cookie: `auction-session-local=${credential}; auction-csrf-local=${csrf}` },
      }));
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(authorizationUrl.href);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const attemptCookie = response.cookies.get(`auction-step-up-local-${state}`);
      expect(attemptCookie).toMatchObject({ httpOnly: true, sameSite: 'lax',
        path: '/api/auth/step-up/callback', maxAge: 300 });
      const jsonResponse = await POST(new NextRequest(`${values.WEB_ORIGIN}/api/auth/step-up`, {
        method: 'POST', headers: { Origin: values.WEB_ORIGIN, 'Sec-Fetch-Site': 'same-origin',
          Accept: 'application/json', 'X-CSRF-Token': csrf,
          Cookie: `auction-session-local=${credential}; auction-csrf-local=${csrf}` },
      }));
      expect(jsonResponse.status).toBe(200);
      expect(await jsonResponse.json()).toEqual({ authorizationUrl: authorizationUrl.href });
      expect(jsonResponse.headers.get('cache-control')).toBe('no-store');
      expect(jsonResponse.cookies.get(`auction-step-up-local-${state}`)).toMatchObject({
        httpOnly: true, path: '/api/auth/step-up/callback', maxAge: 300 });
      const browserEmptyBodyResponse = await POST(new NextRequest(`${values.WEB_ORIGIN}/api/auth/step-up`, {
        method: 'POST', body: '', headers: { Origin: values.WEB_ORIGIN, 'Sec-Fetch-Site': 'same-origin',
          Accept: 'application/json', 'X-CSRF-Token': csrf,
          Cookie: `auction-session-local=${credential}; auction-csrf-local=${csrf}` },
      }));
      expect(browserEmptyBodyResponse.status).toBe(200);
      expect(await browserEmptyBodyResponse.json()).toEqual({ authorizationUrl: authorizationUrl.href });
      const payloadResponse = await POST(new NextRequest(`${values.WEB_ORIGIN}/api/auth/step-up`, {
        method: 'POST', body: '{}', headers: { Origin: values.WEB_ORIGIN, 'Sec-Fetch-Site': 'same-origin',
          Accept: 'application/json', 'X-CSRF-Token': csrf,
          Cookie: `auction-session-local=${credential}; auction-csrf-local=${csrf}` },
      }));
      expect(payloadResponse.status).toBe(400);
      expect(internalHeaders['x-internal-service-credential']).toBe(values.INTERNAL_SERVICE_CREDENTIAL);
      expect(internalBody).toMatchObject({ credential, csrfToken: csrf, origin: values.WEB_ORIGIN,
        binding: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
