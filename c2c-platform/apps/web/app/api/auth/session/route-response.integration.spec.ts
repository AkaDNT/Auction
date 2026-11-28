import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { NextRequest } from 'next/server';
import { GET } from './route';

describe('BFF response validator against malformed internal HTTP fixtures', () => {
  it.each([
    ['array session kind', { sessionKind: ['USER'] }],
    ['invalid UUID', { userId: '-'.repeat(36) }],
    ['duplicate permissions', { permissions: ['seller.review', 'seller.review'] }],
    ['oversized body', {}],
    ['non-JSON content type', {}],
  ])('rejects %s', async (_name, override) => {
    const server = createServer((_request, response) => {
      response.setHeader('Content-Type', _name === 'non-JSON content type' ? 'text/plain' : 'application/json');
      if (_name === 'oversized body') response.write(' '.repeat(20000));
      response.end(JSON.stringify({ userId: randomUUID(), emailVerified: true, sessionKind: 'USER',
        permissions: [], expiresAt: new Date(Date.now() + 10000).toISOString(),
        absoluteExpiresAt: new Date(Date.now() + 20000).toISOString(), ...override }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const values = { IDENTITY_MODE: 'local', WEB_ORIGIN: 'http://localhost:3000',
      INTERNAL_IDENTITY_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      INTERNAL_SERVICE_CREDENTIAL: randomBytes(32).toString('base64url') };
    const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
    Object.assign(process.env, values);
    try {
      const response = await GET(new NextRequest(`${values.WEB_ORIGIN}/api/auth/session`, {
        headers: { Cookie: `auction-session-local=${randomBytes(32).toString('base64url')}` },
      }));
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
});
