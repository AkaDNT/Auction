import type { ListingUploadSigningDetails } from '../../application/reserve-listing-upload';
import { S3UploadCapabilitySigner } from './s3-upload-capability-signer';

describe('S3UploadCapabilitySigner production SDK contract', () => {
  const now = Date.parse('2026-11-20T12:00:00.000Z');
  const clientConfig = {
    region: 'ap-southeast-1',
    forcePathStyle: true,
    endpoint: 'https://s3.local.test',
  };

  function details(overrides: Partial<ListingUploadSigningDetails> = {}): ListingUploadSigningDetails {
    return {
      intentId: '9610e18c-8ca8-4144-bdaa-0ceef7740cb1',
      expiresAt: new Date(now + 15 * 60_000).toISOString(),
      bucket: 'auction-quarantine-test',
      key: 'quarantine/9610e18c-8ca8-4144-bdaa-0ceef7740cb1',
      sizeBytes: 4096,
      contentType: 'image/png',
      sha256: 'c'.repeat(64),
      ...overrides,
    };
  }

  it('signs a server-owned PUT key, checksum, content type and create-only condition', async () => {
    const signer = new S3UploadCapabilitySigner(async () => ({
      accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret-for-signature-test-only',
    }), clientConfig, () => now);
    const capability = await signer.sign(details());
    const url = new URL(capability.url);

    expect(capability.method).toBe('PUT');
    expect(url.hostname).toBe('s3.local.test');
    expect(url.pathname).toContain('/auction-quarantine-test/quarantine/9610e18c-8ca8-4144-bdaa-0ceef7740cb1');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(decodeURIComponent(url.searchParams.get('X-Amz-SignedHeaders') ?? '')).toContain('content-type');
    expect(decodeURIComponent(url.searchParams.get('X-Amz-SignedHeaders') ?? '')).toContain('if-none-match');
    expect(decodeURIComponent(url.searchParams.get('X-Amz-SignedHeaders') ?? '')).toContain('x-amz-checksum-sha256');
    expect(capability.headers).toEqual({
      'content-type': 'image/png',
      'if-none-match': '*',
      'x-amz-checksum-sha256': Buffer.from('c'.repeat(64), 'hex').toString('base64'),
    });
    expect(capability.expiresAt).toBe(new Date(now + 300_000).toISOString());
    expect(capability.url).not.toContain('secret-for-signature-test-only');
  });

  it('limits URL lifetime to the remaining reservation window', async () => {
    const signer = new S3UploadCapabilitySigner(async () => ({
      accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret-for-signature-test-only',
    }), clientConfig, () => now);
    const capability = await signer.sign(details({ expiresAt: new Date(now + 2_500).toISOString() }));

    expect(new URL(capability.url).searchParams.get('X-Amz-Expires')).toBe('2');
    expect(capability.expiresAt).toBe(new Date(now + 2_000).toISOString());
  });

  it('limits URL lifetime to temporary AWS credential expiry', async () => {
    const credentialExpiry = new Date(now + 30_500);
    const signer = new S3UploadCapabilitySigner(async () => ({
      accessKeyId: 'ROTATING_KEY', secretAccessKey: 'rotating-secret-for-signature-test-only',
      sessionToken: 'rotating-session-token-test-only', expiration: credentialExpiry,
    }), clientConfig, () => now);
    const capability = await signer.sign(details());

    expect(new URL(capability.url).searchParams.get('X-Amz-Expires')).toBe('30');
    expect(capability.expiresAt).toBe(new Date(now + 30_000).toISOString());
  });

  it('signs with the same temporary credential whose expiration bounds the URL', async () => {
    const credentialSnapshot = {
      accessKeyId: 'ROTATED_TEMPORARY_KEY',
      secretAccessKey: 'rotated-secret-for-signature-test-only',
      sessionToken: 'rotated-session-token-test-only',
      expiration: new Date(now + 30_500),
    };
    let resolutions = 0;
    const signer = new S3UploadCapabilitySigner(async () => {
      resolutions += 1;
      return credentialSnapshot;
    }, clientConfig, () => now);

    const capability = await signer.sign(details());
    const url = new URL(capability.url);

    expect(url.searchParams.get('X-Amz-Credential')).toContain(credentialSnapshot.accessKeyId);
    expect(url.searchParams.get('X-Amz-Security-Token')).toBe(credentialSnapshot.sessionToken);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('30');
    expect(resolutions).toBe(1);
  });

  it('refuses expired reservations and malformed checksums before signing', async () => {
    const credentialsProvider = jest.fn(async () => ({
      accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret-for-signature-test-only',
    }));
    const signer = new S3UploadCapabilitySigner(credentialsProvider, clientConfig, () => now);

    await expect(signer.sign(details({ sha256: 'not-a-sha256' }))).rejects.toThrow();
    await expect(signer.sign(details({ sizeBytes: 8_388_609 }))).rejects.toThrow();
    expect(credentialsProvider).not.toHaveBeenCalled();
    await expect(signer.sign(details({ expiresAt: new Date(now).toISOString() }))).rejects.toThrow();
    expect(credentialsProvider).toHaveBeenCalledTimes(1);
  });

  it('rejects temporary credentials without an authoritative expiry or already expired at resolution', async () => {
    const noExpiry = new S3UploadCapabilitySigner(async () => ({
      accessKeyId: 'TEMP_KEY', secretAccessKey: 'temp-secret', sessionToken: 'temp-token',
    }), clientConfig, () => now);
    const expired = new S3UploadCapabilitySigner(async () => ({
      accessKeyId: 'EXPIRED_KEY', secretAccessKey: 'expired-secret', sessionToken: 'expired-token',
      expiration: new Date(now - 1),
    }), clientConfig, () => now);

    await expect(noExpiry.sign(details())).rejects.toThrow();
    await expect(expired.sign(details())).rejects.toThrow();
  });

  it('uses the post-resolution clock for intent and credential expiry', async () => {
    let clock = now;
    const signer = new S3UploadCapabilitySigner(async () => {
      clock += 1_000;
      return {
        accessKeyId: 'SHORT_KEY', secretAccessKey: 'short-secret', sessionToken: 'short-token',
        expiration: new Date(now + 20_500),
      };
    }, clientConfig, () => clock);

    const capability = await signer.sign(details({ expiresAt: new Date(now + 2_500).toISOString() }));

    expect(new URL(capability.url).searchParams.get('X-Amz-Expires')).toBe('1');
    expect(capability.expiresAt).toBe(new Date(now + 2_000).toISOString());
  });
});
