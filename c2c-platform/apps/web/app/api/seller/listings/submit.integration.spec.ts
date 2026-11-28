import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NextRequest } from 'next/server';

const routeRequire = createRequire(__filename);
function optionalRoute(path: string): Record<string, unknown> {
  try { return routeRequire(path) as Record<string, unknown>; }
  catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'MODULE_NOT_FOUND') return {};
    throw error;
  }
}
const submitRoute = optionalRoute('./[listingId]/submit/route') as {
  POST?: (request: NextRequest, context: { params: Promise<{ listingId: string }> }) => Promise<Response>;
};
const { load } = routeRequire('js-yaml') as { load(source: string): unknown };
const contract = load(readFileSync(resolve(__dirname, '../../../../../../packages/contracts/bff-openapi.yaml'), 'utf8')) as {
  paths: Record<string, Record<string, { operationId?: string; responses: Record<string, unknown> }>>;
};

describe('Seller listing submission BFF route', () => {
  const origin = 'http://localhost:3000';
  const listingId = randomUUID();
  const session = randomBytes(32).toString('base64url');
  const csrf = randomBytes(32).toString('base64url');
  const internalCredential = randomBytes(32).toString('base64url');
  let previous: Record<string, string | undefined>;
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    const values = { IDENTITY_MODE: 'local', WEB_ORIGIN: origin,
      INTERNAL_IDENTITY_BASE_URL: 'http://127.0.0.1:9999', INTERNAL_SERVICE_CREDENTIAL: internalCredential };
    previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
    Object.assign(process.env, values);
  });
  afterEach(() => {
    fetchSpy?.mockRestore();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  it('registers the submit route and documents its response contract', () => {
    expect(typeof submitRoute.POST).toBe('function');
    expect(contract.paths['/api/seller/listings/{listingId}/submit']?.post?.operationId)
      .toBe('submitOwnListingForReview');
  });

  it('forwards the exact optimistic concurrency command with browser protections and projects the result', async () => {
    const command = { expectedVersion: '7', expectedManifestRevision: '3' };
    const result = { listingId, status: 'PENDING_REVIEW', version: '8', currentContentVersion: '4' };
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify(result), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    const incoming = request(`${origin}/api/seller/listings/${listingId}/submit`, command);
    const response = await submitRoute.POST!(incoming, { params: Promise.resolve({ listingId }) });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual(result);
    const [url, init] = fetchSpy.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe(`http://127.0.0.1:9999/internal/seller/listings/${listingId}/submit`);
    expect(JSON.parse(String(init.body))).toEqual({ credential: session, csrfToken: csrf, origin,
      idempotencyKey: incoming.headers.get('idempotency-key'), command });
    expect(new Headers(init.headers).get('x-internal-service-credential')).toBe(internalCredential);
  });

  it('rejects invalid ids, malformed commands, unsafe projections, and missing CSRF before exposing data', async () => {
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      listingId, status: 'PENDING_REVIEW', version: '8', currentContentVersion: '4', sellerEmail: 'private@example.test',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const invalidId = await submitRoute.POST!(request(`${origin}/api/seller/listings/not-a-uuid/submit`, {
      expectedVersion: '1', expectedManifestRevision: '1',
    }), { params: Promise.resolve({ listingId: 'not-a-uuid' }) });
    expect(invalidId.status).toBe(400);

    const unknownField = await submitRoute.POST!(request(`${origin}/api/seller/listings/${listingId}/submit`, {
      expectedVersion: '1', expectedManifestRevision: '1', unexpected: true,
    }), { params: Promise.resolve({ listingId }) });
    expect(unknownField.status).toBe(400);

    const privateField = await submitRoute.POST!(request(`${origin}/api/seller/listings/${listingId}/submit`, {
      expectedVersion: '1', expectedManifestRevision: '1',
    }), { params: Promise.resolve({ listingId }) });
    expect(privateField.status).toBe(503);
    expect(JSON.stringify(await privateField.json())).not.toContain('private@example.test');

    const noCsrf = await submitRoute.POST!(new NextRequest(`${origin}/api/seller/listings/${listingId}/submit`, {
      method: 'POST', body: JSON.stringify({ expectedVersion: '1', expectedManifestRevision: '1' }),
      headers: { cookie: `auction-session-local=${session}`, origin, 'content-type': 'application/json',
        'idempotency-key': randomUUID() },
    }), { params: Promise.resolve({ listingId }) });
    expect(noCsrf.status).toBe(403);
  });

  function request(url: string, body: unknown): NextRequest {
    return new NextRequest(url, { method: 'POST', body: JSON.stringify(body), headers: {
      cookie: `auction-session-local=${session}; auction-csrf-local=${csrf}`,
      origin, 'content-type': 'application/json', 'x-csrf-token': csrf, 'idempotency-key': randomUUID(),
    } });
  }
});
