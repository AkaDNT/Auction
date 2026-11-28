import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NextRequest } from 'next/server';
import { GET, POST } from '../seller/listings/route';
import { PATCH } from '../seller/listings/[listingId]/route';
import { GET as readListingMedia, PUT as putListingMedia } from '../seller/listings/[listingId]/media/route';
import { POST as reserveListingUpload } from '../seller/listings/[listingId]/uploads/route';
const listingUploadRoutes = createRequire(__filename)('../seller/listings/[listingId]/uploads/route') as {
  GET?: (request: NextRequest, context: { params: Promise<{ listingId: string }> }) => Promise<Response>;
};
const uploadCancellationRoutes = createRequire(__filename)('../seller/listings/[listingId]/uploads/[intentId]/route') as {
  DELETE?: (request: NextRequest,
    context: { params: Promise<{ listingId: string; intentId: string }> }) => Promise<Response>;
};

const { load } = createRequire(__filename)('js-yaml') as { load(source: string): unknown };
const contract = load(readFileSync(resolve(__dirname, '../../../../../packages/contracts/bff-openapi.yaml'), 'utf8')) as {
  paths: Record<string, Record<string, { responses: Record<string, { headers?: Record<string, unknown>; content?: unknown }> }>>;
};

describe('Seller listings BFF integration contract', () => {
  const origin = 'http://localhost:3000';
  let previous: Record<string, string | undefined>;
  let fetchSpy: jest.SpyInstance;
  const credential = randomBytes(32).toString('base64url');
  const csrf = randomBytes(32).toString('base64url');
  const internalCredential = randomBytes(32).toString('base64url');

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

  it('registers the listing-scoped upload status GET handler at the real route module', () => {
    expect(typeof listingUploadRoutes.GET).toBe('function');
  });

  it('declares an idempotent seller cancellation contract for one upload intent', () => {
    expect(contract.paths['/api/seller/listings/{listingId}/uploads/{intentId}']?.delete?.responses['200'])
      .toBeDefined();
  });

  it('cancels one upload through the authenticated BFF boundary without leaking upstream fields', async () => {
    const listingId = randomUUID();
    const intentId = randomUUID();
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      listingId, intentId, state: 'CANCELLED',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const cancelRequest = request(`${origin}/api/seller/listings/${listingId}/uploads/${intentId}`, 'DELETE');
    const response = await uploadCancellationRoutes.DELETE!(cancelRequest,
    { params: Promise.resolve({ listingId, intentId }) });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await response.json()).toEqual({ listingId, intentId, state: 'CANCELLED' });
    const [url, init] = fetchSpy.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe(`http://127.0.0.1:9999/internal/seller/listings/${listingId}/uploads/${intentId}/cancel`);
    expect(init.method).toBe('POST');
    expect(init.cache).toBe('no-store');
    expect(JSON.parse(String(init.body))).toEqual({ credential, csrfToken: csrf, origin,
      idempotencyKey: cancelRequest.headers.get('idempotency-key'), command: {} });

    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({
      listingId, intentId, state: 'CANCELLED', storageKey: 'must-not-leak',
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const invalid = await uploadCancellationRoutes.DELETE!(request(
      `${origin}/api/seller/listings/${listingId}/uploads/${intentId}`, 'DELETE'),
    { params: Promise.resolve({ listingId, intentId }) });
    expect(invalid.status).toBe(503);
    expect(JSON.stringify(await invalid.json())).not.toContain('must-not-leak');
  });

  it('forwards upload status reads through the authenticated internal boundary and validates its projection', async () => {
    const listingId = randomUUID();
    const projection = { listingId, version: '3', manifestRevision: '9', uploads: [{
      intentId: randomUUID(), state: 'PROCESSING', expiresAt: '2026-11-20T10:00:00.000Z',
      assetId: randomUUID(), position: null,
    }] };
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify(projection),
      { status: 200, headers: { 'content-type': 'application/json' } }));
    const response = await listingUploadRoutes.GET!(request(`${origin}/api/seller/listings/${listingId}/uploads`),
      { params: Promise.resolve({ listingId }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(projection);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    const [url, init] = fetchSpy.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe(`http://127.0.0.1:9999/internal/seller/listings/${listingId}/uploads/read`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ credential });
    expect(new Headers(init.headers).get('x-internal-service-credential')).toBe(internalCredential);

    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ ...projection, uploads: [{
      ...projection.uploads[0], quarantineKey: 'must-not-cross-bff',
    }] }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const invalid = await listingUploadRoutes.GET!(request(`${origin}/api/seller/listings/${listingId}/uploads`),
      { params: Promise.resolve({ listingId }) });
    expect(invalid.status).toBe(503);
    expect(await invalid.json()).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  function request(url: string, method = 'GET', body?: unknown, headers: Record<string,string> = {}) {
    return new NextRequest(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: {
      cookie: `auction-session-local=${credential}; auction-csrf-local=${csrf}`,
      ...(method !== 'GET' ? { origin, 'content-type': 'application/json', 'x-csrf-token': csrf,
        'idempotency-key': randomUUID() } : {}), ...headers,
    } });
  }

  it('maps own-listings query through the BFF and validates the exact upstream response', async () => {
    const listingId = randomUUID();
    const page = { items: [{ listingId, status: 'DRAFT', version: '1', currentContentVersion: '1',
      title: 'Test listing', description: 'A sufficiently long fixture description', categoryCode: 'electronics',
      conditionCode: 'used-good', createdAt: '2026-11-18T10:00:00.000Z', updatedAt: '2026-11-18T10:00:00.000Z' }], nextCursor: null };
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify(page),
      { status: 200, headers: { 'content-type': 'application/json' } }));
    const response = await GET(request(`${origin}/api/seller/listings?limit=3`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(page);
    const [url, init] = fetchSpy.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe('http://127.0.0.1:9999/internal/seller/listings/read');
    expect(JSON.parse(String(init.body))).toEqual({ credential, limit: 3 });
    expect(new Headers(init.headers).get('x-internal-service-credential')).toBe(internalCredential);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(contract.paths['/api/seller/listings'].get.responses['200']).toBeDefined();
  });

  it('rejects malformed query and never forwards unknown parameters', async () => {
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('{}',
      { status: 200, headers: { 'content-type': 'application/json' } }));
    const response = await GET(request(`${origin}/api/seller/listings?limit=2&admin=true`));
    expect(response.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('creates a draft with browser session, CSRF and idempotency boundary, then allowlists response fields', async () => {
    const listingId = randomUUID();
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      listingId, status: 'DRAFT', version: '1',
    }), { status: 201, headers: { 'content-type': 'application/json' } }));
    const response = await POST(request(`${origin}/api/seller/listings`, 'POST', {
      title: 'Test listing', description: 'A sufficiently long fixture description',
      categoryCode: 'electronics', conditionCode: 'used-good',
    }));
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ listingId, status: 'DRAFT', version: '1' });
    const [url, init] = fetchSpy.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe('http://127.0.0.1:9999/internal/seller/listings/create');
    expect(JSON.parse(String(init.body))).toMatchObject({ credential, csrfToken: csrf, origin,
      command: { categoryCode: 'electronics' } });
    expect(contract.paths['/api/seller/listings'].post.responses['201']).toBeDefined();
  });

  it('fails closed when internal JSON contains extra fields', async () => {
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({
        listingId: randomUUID(), status: 'DRAFT', version: '1', ownerEmail: 'private@example.test',
      }), { status: 201, headers: { 'content-type': 'application/json' } }));
      const response = await POST(request(`${origin}/api/seller/listings`, 'POST', {
        title: 'Test listing', description: 'A sufficiently long fixture description',
        categoryCode: 'electronics', conditionCode: 'used-good',
      }));
      expect(response.status).toBe(503);
      const body = await response.json();
      expect(body).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      expect(JSON.stringify(body)).not.toContain('private@example.test');
    } finally { errorLog.mockRestore(); }
  });

  it('edits an owned listing through the mutation boundary and preserves the exact response contract', async () => {
    const listingId = randomUUID();
    const result = { listingId, status: 'REJECTED', version: '2', currentContentVersion: '2' };
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify(result),
      { status: 200, headers: { 'content-type': 'application/json' } }));
    const response = await PATCH(request(`${origin}/api/seller/listings/${listingId}`, 'PATCH', {
      expectedVersion: '1', title: 'Updated listing', description: 'A sufficiently long updated description',
      categoryCode: 'electronics', conditionCode: 'used-fair',
    }), { params: Promise.resolve({ listingId }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(result);
    const [url, init] = fetchSpy.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe(`http://127.0.0.1:9999/internal/seller/listings/${listingId}/edit`);
    expect(JSON.parse(String(init.body))).toMatchObject({ credential, csrfToken: csrf, origin,
      command: { expectedVersion: '1', conditionCode: 'used-fair' } });
    expect(contract.paths['/api/seller/listings/{listingId}'].patch.responses['200']).toBeDefined();
  });

  it('replaces listing media through the authenticated BFF and validates the exact response', async () => {
    const listingId = randomUUID();
    const assetId = randomUUID();
    const result = { listingId, version: '1', manifestRevision: '2', assetIds: [assetId] };
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify(result),
      { status: 200, headers: { 'content-type': 'application/json' } }));
    const response = await putListingMedia(request(`${origin}/api/seller/listings/${listingId}/media`, 'PUT', {
      expectedVersion: '1', expectedManifestRevision: '1', assetIds: [assetId],
    }), { params: Promise.resolve({ listingId }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(result);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const [url, init] = fetchSpy.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe(`http://127.0.0.1:9999/internal/seller/listings/${listingId}/media`);
    expect(init.method).toBe('PUT');
    expect(JSON.parse(String(init.body))).toMatchObject({ credential, csrfToken: csrf, origin,
      command: { expectedVersion: '1', expectedManifestRevision: '1', assetIds: [assetId] } });
  });

  it('reads only the exact private-media response through the seller session boundary', async () => {
    const listingId = randomUUID();
    const assetId = randomUUID();
      const signingDate = new Date(Math.floor(Date.now() / 1_000) * 1_000);
      const expiresAt = new Date(signingDate.getTime() + 60_000).toISOString();
      const amzDate = signingDate.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    const result = { listingId, version: '1', manifestRevision: '2', items: [{ assetId, position: 0, variants: {
        thumbnail: { url: `https://private.s3.ap-southeast-1.amazonaws.com/object?versionId=thumb&X-Amz-Date=${amzDate}&X-Amz-Expires=60`, expiresAt },
        detail: { url: `https://private.s3.ap-southeast-1.amazonaws.com/object?versionId=detail&X-Amz-Date=${amzDate}&X-Amz-Expires=60`, expiresAt },
    } }] };
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify(result),
      { status: 200, headers: { 'content-type': 'application/json' } }));

    const response = await readListingMedia(request(`${origin}/api/seller/listings/${listingId}/media`),
      { params: Promise.resolve({ listingId }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(result);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    const [url, init] = fetchSpy.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe(`http://127.0.0.1:9999/internal/seller/listings/${listingId}/media/read`);
    expect(init.method).toBe('POST');
    expect(init.cache).toBe('no-store');
    expect(JSON.parse(String(init.body))).toEqual({ credential });
    expect(contract.paths['/api/seller/listings/{listingId}/media'].get.responses['200']).toBeDefined();
  });

  it('rejects non-HTTPS or overlong media capabilities and hides the invalid upstream payload', async () => {
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const listingId = randomUUID();
      const assetId = randomUUID();
      const result = { listingId, version: '1', manifestRevision: '2', items: [{ assetId, position: 0,
        variants: {
          thumbnail: { url: 'http://unsafe.example/object?versionId=1&X-Amz-Expires=60',
            expiresAt: new Date(Date.now() + 60_000).toISOString() },
          detail: { url: 'https://private.example/object?versionId=2&X-Amz-Expires=3600',
            expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
        } }] };
      fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify(result),
        { status: 200, headers: { 'content-type': 'application/json' } }));
      const response = await readListingMedia(request(`${origin}/api/seller/listings/${listingId}/media`),
        { params: Promise.resolve({ listingId }) });
      expect(response.status).toBe(503);
      expect(JSON.stringify(await response.json())).not.toContain('private.example');

      const staleDate = new Date(Date.now() - 120_000).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({
        listingId, version: '1', manifestRevision: '2', items: [{ assetId, position: 0, variants: {
          thumbnail: { url: `https://private.example/object?versionId=1&X-Amz-Date=${staleDate}&X-Amz-Expires=60`,
            expiresAt: new Date(Date.now() + 60_000).toISOString() },
          detail: { url: `https://private.example/object?versionId=2&X-Amz-Date=${staleDate}&X-Amz-Expires=60`,
            expiresAt: new Date(Date.now() + 60_000).toISOString() },
        } }] }), { status: 200, headers: { 'content-type': 'application/json' } }));
      const stale = await readListingMedia(request(`${origin}/api/seller/listings/${listingId}/media`),
        { params: Promise.resolve({ listingId }) });
      expect(stale.status).toBe(503);
    } finally { errorLog.mockRestore(); }
  });

  it('fails closed when media response includes capability or private fields outside the schema', async () => {
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const listingId = randomUUID();
      fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({
        listingId, version: '1', manifestRevision: '2', assetIds: [], uploadUrl: 'https://secret.invalid',
      }), { status: 200, headers: { 'content-type': 'application/json' } }));
      const response = await putListingMedia(request(`${origin}/api/seller/listings/${listingId}/media`, 'PUT', {
        expectedVersion: '1', expectedManifestRevision: '1', assetIds: [],
      }), { params: Promise.resolve({ listingId }) });
      expect(response.status).toBe(503);
      expect(JSON.stringify(await response.json())).not.toContain('secret.invalid');
    } finally { errorLog.mockRestore(); }
  });

  it('reserves a listing upload through the browser boundary and preserves the capability contract', async () => {
    const listingId = randomUUID();
    const intentId = randomUUID();
    const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
    const capability = { url: 'https://bucket.s3.ap-southeast-1.amazonaws.com/quarantine/object?X-Amz-Signature=synthetic',
      method: 'PUT', headers: { 'content-type': 'image/png', 'if-none-match': '*',
        'x-amz-checksum-sha256': Buffer.from('a'.repeat(64), 'hex').toString('base64') },
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString() };
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      intentId, expiresAt, capability,
    }), { status: 201, headers: { 'content-type': 'application/json' } }));
    const response = await reserveListingUpload(request(`${origin}/api/seller/listings/${listingId}/uploads`, 'POST', {
      expectedVersion: '1', expectedManifestRevision: '1', sizeBytes: 4,
      contentType: 'image/png', sha256: 'a'.repeat(64),
    }), { params: Promise.resolve({ listingId }) });

    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await response.json()).toEqual({ intentId, expiresAt, capability });
    const [url, init] = fetchSpy.mock.calls[0] as [URL, RequestInit];
    expect(String(url)).toBe(`http://127.0.0.1:9999/internal/seller/listings/${listingId}/uploads`);
    expect(init.method).toBe('POST');
    expect(init.cache).toBe('no-store');
    expect(JSON.parse(String(init.body))).toMatchObject({ credential, csrfToken: csrf, origin,
      command: { expectedVersion: '1', expectedManifestRevision: '1', sha256: 'a'.repeat(64) } });
    expect(contract.paths['/api/seller/listings/{listingId}/uploads'].post.responses['201']).toBeDefined();
  });

  it('allows replay without a capability but rejects malformed or unexpected capability fields', async () => {
    const listingId = randomUUID();
    const base = { intentId: randomUUID(), expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() };
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      ...base, capability: null,
    }), { status: 201, headers: { 'content-type': 'application/json' } }));
    const replay = await reserveListingUpload(request(`${origin}/api/seller/listings/${listingId}/uploads`, 'POST', {
      expectedVersion: '1', expectedManifestRevision: '1', sizeBytes: 4,
      contentType: 'image/png', sha256: 'a'.repeat(64),
    }), { params: Promise.resolve({ listingId }) });
    expect(replay.status).toBe(201);
    expect((await replay.json()).capability).toBeNull();

    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({
        ...base, capability: { url: 'https://bucket.s3.example/upload', method: 'PUT', headers: {},
          expiresAt: base.expiresAt, secret: 'must-not-leak' },
      }), { status: 201, headers: { 'content-type': 'application/json' } }));
      const invalid = await reserveListingUpload(request(`${origin}/api/seller/listings/${listingId}/uploads`, 'POST', {
        expectedVersion: '1', expectedManifestRevision: '1', sizeBytes: 4,
        contentType: 'image/png', sha256: 'a'.repeat(64),
      }), { params: Promise.resolve({ listingId }) });
      expect(invalid.status).toBe(503);
      expect(JSON.stringify(await invalid.json())).not.toContain('must-not-leak');
    } finally { errorLog.mockRestore(); }
  });

  it('preserves concealed listing ownership as a safe 404 response', async () => {
    const listingId = randomUUID();
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 404 }));
    const response = await PATCH(request(`${origin}/api/seller/listings/${listingId}`, 'PATCH', {
      expectedVersion: '1', title: 'Attempted update', description: 'A sufficiently long attempted description',
      categoryCode: 'electronics', conditionCode: 'used-good',
    }), { params: Promise.resolve({ listingId }) });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'NOT_FOUND', requestId: expect.any(String) });
  });
});
