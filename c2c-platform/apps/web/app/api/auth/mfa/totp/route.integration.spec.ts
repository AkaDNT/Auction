import { NextRequest } from 'next/server';
import { POST as begin } from './route';
import { POST as complete } from './verify/route';

describe('TOTP enrollment BFF production routes', () => {
  const credential = 'a'.repeat(43);
  const csrf = 'b'.repeat(43);
  const service = 'c'.repeat(43);
  const previous = { ...process.env };

  beforeAll(() => Object.assign(process.env, { IDENTITY_MODE: 'local', WEB_ORIGIN: 'http://localhost:3000',
    INTERNAL_IDENTITY_BASE_URL: 'http://127.0.0.1:4001', INTERNAL_SERVICE_CREDENTIAL: service }));
  afterAll(() => { process.env = previous; });
  afterEach(() => jest.restoreAllMocks());

  function request(path: string, body?: string) {
    return new NextRequest(`http://localhost:3000${path}`, { method: 'POST', body,
      headers: { Origin: 'http://localhost:3000', 'sec-fetch-site': 'same-origin',
        'x-csrf-token': csrf, Cookie: `auction-session-local=${credential}; auction-csrf-local=${csrf}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) } });
  }

  it('maps one-time provider setup material without cacheable response metadata', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({ secretCode: 'JBSWY3DPEHPK3PXP' }),
      { status: 201, headers: { 'Content-Type': 'application/json' } }));
    const response = await begin(request('/api/auth/mfa/totp'));
    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('expires')).toBe('0');
    await expect(response.json()).resolves.toEqual({ secretCode: 'JBSWY3DPEHPK3PXP',
      otpauthUri: 'otpauth://totp/Auction%20C2C?secret=JBSWY3DPEHPK3PXP&issuer=Auction+C2C&algorithm=SHA1&digits=6&period=30' });
    expect(global.fetch).toHaveBeenCalledWith(new URL('http://127.0.0.1:4001/internal/identity/mfa/totp/enrollment'),
      expect.objectContaining({ body: JSON.stringify({ credential, csrfToken: csrf, origin: 'http://localhost:3000' }) }));
  });

  it('validates and forwards only a six-digit code', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({ enrolled: true }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const invalid = await complete(request('/api/auth/mfa/totp/verify', JSON.stringify({ userCode: '12x456' })));
    expect(invalid.status).toBe(400);
    expect(global.fetch).not.toHaveBeenCalled();
    const response = await complete(request('/api/auth/mfa/totp/verify', JSON.stringify({ userCode: '123456' })));
    expect(response.status).toBe(200);
    expect(response.headers.get('expires')).toBe('0');
    await expect(response.json()).resolves.toEqual({ enrolled: true });
  });
});
