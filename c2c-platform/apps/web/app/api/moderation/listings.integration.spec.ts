import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NextRequest } from 'next/server';

const routeRequire = createRequire(__filename);
function optionalRoute(path: string): Record<string, unknown> {
  try { return routeRequire(path) as Record<string, unknown>; } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'MODULE_NOT_FOUND') return {};
    throw error;
  }
}
const queueRoute = optionalRoute('./listings/route') as { GET?: (request: NextRequest) => Promise<Response> };
const previewRoute = optionalRoute('./listings/[listingId]/preview/route') as {
  GET?: (request: NextRequest, context: { params: Promise<{ listingId: string }> }) => Promise<Response>;
};
const reviewRoute = optionalRoute('./listings/[listingId]/review/route') as {
  POST?: (request: NextRequest, context: { params: Promise<{ listingId: string }> }) => Promise<Response>;
};
const suspendRoute = optionalRoute('./listings/[listingId]/suspend/route') as {
  POST?: (request: NextRequest, context: { params: Promise<{ listingId: string }> }) => Promise<Response>;
};
const { load } = routeRequire('js-yaml') as { load(source: string): unknown };
const contract = load(readFileSync(resolve(__dirname, '../../../../../packages/contracts/bff-openapi.yaml'), 'utf8')) as {
  paths: Record<string, Record<string, { operationId?: string; responses: Record<string, unknown> }>>;
};

describe('Listing moderation BFF production route modules', () => {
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

  it('registers queue, preview, review and suspension handlers and documents each route', () => {
    expect(typeof queueRoute.GET).toBe('function');
    expect(typeof previewRoute.GET).toBe('function');
    expect(typeof reviewRoute.POST).toBe('function');
    expect(typeof suspendRoute.POST).toBe('function');
    expect(contract.paths['/api/moderation/listings']?.get?.operationId).toBe('readListingModerationQueue');
    expect(contract.paths['/api/moderation/listings/{listingId}/preview']?.get?.operationId)
      .toBe('readListingModerationPreview');
    expect(contract.paths['/api/moderation/listings/{listingId}/review']?.post?.operationId)
      .toBe('decideListingModeration');
    expect(contract.paths['/api/moderation/listings/{listingId}/suspend']?.post?.operationId)
      .toBe('suspendPublishedListing');
  });

  it('reads a bounded queue through the session BFF and rejects extra upstream fields', async () => {
    const queue = { items: [{ listingId, version: '3', submittedAt: '2026-11-21T10:00:00.000Z',
      title: 'Fixture listing', categoryCode: 'electronics', conditionCode: 'used-good' }], nextCursor: null };
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify(queue), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    const response = await queueRoute.GET!(request(`${origin}/api/moderation/listings?limit=20`));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual(queue);
    const [url, init] = fetchSpy.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe('http://127.0.0.1:9999/internal/moderation/listings/queue/read');
    expect(JSON.parse(String(init.body))).toEqual({ credential: session, csrfToken: csrf, origin,
      limit: 20 });
    expect(new Headers(init.headers).get('x-internal-service-credential')).toBe(internalCredential);

    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ ...queue, items: [{ ...queue.items[0], sellerEmail: 'private@example.test' }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    const invalid = await queueRoute.GET!(request(`${origin}/api/moderation/listings`));
    expect(invalid.status).toBe(503);
    expect(JSON.stringify(await invalid.json())).not.toContain('private@example.test');
  });

  it('rejects unknown queue query fields and missing CSRF binding before the internal call', async () => {
    fetchSpy = jest.spyOn(global, 'fetch');
    const unknown = await queueRoute.GET!(request(`${origin}/api/moderation/listings?limit=20&includePrivate=true`));
    expect(unknown.status).toBe(400);
    const noCsrf = await queueRoute.GET!(new NextRequest(`${origin}/api/moderation/listings`, {
      headers: { cookie: `auction-session-local=${session}` },
    }));
    expect(noCsrf.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reads only the requested preview version and allowlists signed media response fields', async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const preview = { listingId, listingVersion: '3', manifestRevision: '2', submittedAt: '2026-11-21T10:00:00.000Z',
      title: 'Fixture listing', description: 'A sufficiently long description for review',
      categoryCode: 'electronics', conditionCode: 'used-good', images: [{ assetId: randomUUID(), position: 0,
        thumbnail: { url: 'https://media.example.test/thumb?signature=synthetic', expiresAt },
        detail: { url: 'https://media.example.test/detail?signature=synthetic', expiresAt } }] };
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify(preview), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    const response = await previewRoute.GET!(request(`${origin}/api/moderation/listings/${listingId}/preview?version=3`),
      { params: Promise.resolve({ listingId }) });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual(preview);
    const [url, init] = fetchSpy.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe(`http://127.0.0.1:9999/internal/moderation/listings/${listingId}/preview/read`);
    expect(JSON.parse(String(init.body))).toEqual({ credential: session, csrfToken: csrf, origin, version: '3' });

    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ ...preview, storageKey: 'private/key' }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    const invalid = await previewRoute.GET!(request(`${origin}/api/moderation/listings/${listingId}/preview?version=3`),
      { params: Promise.resolve({ listingId }) });
    expect(invalid.status).toBe(503);
    expect(JSON.stringify(await invalid.json())).not.toContain('private/key');

    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ ...preview, images: [{ ...preview.images[0],
      thumbnail: { ...preview.images[0]!.thumbnail, expiresAt: new Date(Date.now() + 5 * 60_000).toISOString() } }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    const excessiveCapability = await previewRoute.GET!(request(
      `${origin}/api/moderation/listings/${listingId}/preview?version=3`),
    { params: Promise.resolve({ listingId }) });
    expect(excessiveCapability.status).toBe(503);
  });

  it('forwards review and suspend commands with their idempotency keys and exact safe result projections', async () => {
    const reviewCommand = { testData: true, listingVersion: '3', decision: 'APPROVED',
      reason: 'Fixture content meets requirements' };
    const reviewResult = { listingId, listingVersion: '3', decision: 'APPROVED', status: 'APPROVED', version: '4' };
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(reviewResult), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    const reviewRequest = request(`${origin}/api/moderation/listings/${listingId}/review`, 'POST', reviewCommand);
    const review = await reviewRoute.POST!(reviewRequest, { params: Promise.resolve({ listingId }) });
    expect(review.status).toBe(200);
    expect(review.headers.get('cache-control')).toBe('no-store');
    expect(await review.json()).toEqual(reviewResult);
    const [reviewUrl, reviewInit] = fetchSpy.mock.calls[0] as [URL, RequestInit];
    expect(String(reviewUrl)).toBe(`http://127.0.0.1:9999/internal/moderation/listings/${listingId}/review`);
    expect(JSON.parse(String(reviewInit.body))).toEqual({ credential: session, csrfToken: csrf, origin,
      idempotencyKey: reviewRequest.headers.get('idempotency-key'), command: reviewCommand });

    const suspendResult = { listingId, status: 'SUSPENDED', version: '5', auctionHandoff: 'PENDING' };
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify(suspendResult), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    const suspendCommand = { testData: true, reason: 'Fixture safety review required' };
    const suspendRequest = request(`${origin}/api/moderation/listings/${listingId}/suspend`, 'POST', suspendCommand);
    const suspended = await suspendRoute.POST!(suspendRequest, { params: Promise.resolve({ listingId }) });
    expect(suspended.status).toBe(200);
    expect(await suspended.json()).toEqual(suspendResult);
    const [suspendUrl, suspendInit] = fetchSpy.mock.calls[1] as [URL, RequestInit];
    expect(String(suspendUrl)).toBe(`http://127.0.0.1:9999/internal/moderation/listings/${listingId}/suspend`);
    expect(JSON.parse(String(suspendInit.body))).toEqual({ credential: session, csrfToken: csrf, origin,
      idempotencyKey: suspendRequest.headers.get('idempotency-key'), command: suspendCommand });
  });

  it('rejects invalid moderation reasons before forwarding a business command', async () => {
    fetchSpy = jest.spyOn(global, 'fetch');
    const tooShort = await reviewRoute.POST!(request(`${origin}/api/moderation/listings/${listingId}/review`, 'POST', {
      testData: true, listingVersion: '3', decision: 'REJECTED', reason: ' short  ',
    }), { params: Promise.resolve({ listingId }) });
    expect(tooShort.status).toBe(400);
    const unknown = await suspendRoute.POST!(request(`${origin}/api/moderation/listings/${listingId}/suspend`, 'POST', {
      testData: true, reason: 'Long enough fixture reason', unexpected: 'must not be forwarded',
    }), { params: Promise.resolve({ listingId }) });
    expect(unknown.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  function request(url: string, method = 'GET', body?: unknown): NextRequest {
    return new NextRequest(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: {
      cookie: `auction-session-local=${session}; auction-csrf-local=${csrf}`,
      ...(method !== 'GET' ? { origin, 'content-type': 'application/json', 'x-csrf-token': csrf,
        'idempotency-key': randomUUID() } : {}),
    } });
  }
});
