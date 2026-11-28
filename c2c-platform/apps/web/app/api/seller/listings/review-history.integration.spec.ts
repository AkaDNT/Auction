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
const historyRoute = optionalRoute('./[listingId]/review-history/route') as {
  GET?: (request: NextRequest, context: { params: Promise<{ listingId: string }> }) => Promise<Response>;
};
const { load } = routeRequire('js-yaml') as { load(source: string): unknown };
const contract = load(readFileSync(resolve(__dirname, '../../../../../../packages/contracts/bff-openapi.yaml'), 'utf8')) as {
  paths: Record<string, Record<string, { operationId?: string; responses: Record<string, unknown> }>>;
  components: { schemas: Record<string, { required?: string[]; properties?: Record<string, unknown> }> };
};

describe('Seller listing review history BFF route', () => {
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

  it('registers the GET route and documents its strict no-store contract', () => {
    expect(typeof historyRoute.GET).toBe('function');
    const operation = contract.paths['/api/seller/listings/{listingId}/review-history']?.get;
    expect(operation?.operationId).toBe('readOwnListingReviewHistory');
    expect(operation?.responses['200']).toMatchObject({
      headers: { 'Cache-Control': { $ref: '#/components/headers/NoStore' } },
      content: { 'application/json': { schema: { $ref: '#/components/schemas/OwnListingReviewHistory' } } },
    });
    expect(contract.components.schemas.OwnListingReviewHistory?.required).toEqual(['listingId', 'items']);
    expect(contract.components.schemas.OwnListingReviewHistoryItem?.required)
      .toEqual(['listingVersion', 'decision', 'reason', 'decidedAt']);
  });

  it('forwards the server session proof and exposes only the bounded owner-history projection', async () => {
    const result = { listingId, items: [{ listingVersion: '3', decision: 'REJECTED',
      reason: "Please clarify the item's condition", decidedAt: '2026-11-21T12:30:00.000000Z' }] };
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify(result), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    const request = browserRequest();
    const response = await historyRoute.GET!(request, { params: Promise.resolve({ listingId }) });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await response.json()).toEqual(result);
    const [url, init] = fetchSpy.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe(`http://127.0.0.1:9999/internal/moderation/listings/${listingId}/own-history/read`);
    expect(init.method).toBe('POST');
    expect(init.cache).toBe('no-store');
    expect(JSON.parse(String(init.body))).toEqual({ credential: session, csrfToken: csrf, origin });
    expect(new Headers(init.headers).get('x-internal-service-credential')).toBe(internalCredential);
  });

  it('fails closed for absent browser credentials, malformed upstream data and owner-scope 404', async () => {
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      listingId, items: [{ listingVersion: '1', decision: 'REJECTED', reason: 'private moderation reason',
        decidedAt: '2026-11-21T12:30:00.000Z', reviewerId: randomUUID() }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const malformed = await historyRoute.GET!(browserRequest(), { params: Promise.resolve({ listingId }) });
    expect(malformed.status).toBe(503);
    expect(JSON.stringify(await malformed.json())).not.toContain('private moderation reason');

    const noCsrf = await historyRoute.GET!(new NextRequest(`${origin}/api/seller/listings/${listingId}/review-history`, {
      headers: { cookie: `auction-session-local=${session}` },
    }), { params: Promise.resolve({ listingId }) });
    expect(noCsrf.status).toBe(403);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    fetchSpy.mockResolvedValue(new Response(JSON.stringify({ code: 'NOT_FOUND', message: 'Not found',
      requestId: randomUUID(), reason: 'private moderation reason' }), { status: 404,
      headers: { 'content-type': 'application/json' } }));
    const notOwner = await historyRoute.GET!(browserRequest(), { params: Promise.resolve({ listingId }) });
    expect(notOwner.status).toBe(404);
    expect(JSON.stringify(await notOwner.json())).not.toContain('private moderation reason');
  });

  it('rejects invalid listing IDs before making an internal request', async () => {
    fetchSpy = jest.spyOn(global, 'fetch');
    const response = await historyRoute.GET!(browserRequest(), { params: Promise.resolve({ listingId: 'bad-id' }) });
    expect(response.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  function browserRequest(): NextRequest {
    return new NextRequest(`${origin}/api/seller/listings/${listingId}/review-history`, {
      headers: { cookie: `auction-session-local=${session}; auction-csrf-local=${csrf}` },
    });
  }
});
