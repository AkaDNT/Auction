import { S3VersionedMediaReadUrlSigner } from './s3-versioned-media-read-url-signer';

describe('S3VersionedMediaReadUrlSigner SDK contract', () => {
  const now = Date.parse('2026-11-20T12:00:00.000Z');
  const reference = {
    bucket: 'private-processed-media',
    key: 'processed/asset-1/thumbnail.webp',
    versionId: 'version-17',
  };

  it('signs a private exact version for 60 seconds with inline WebP response headers', async () => {
    const signer = new S3VersionedMediaReadUrlSigner(async () => ({
      accessKeyId: 'SYNTHETIC_ACCESS_KEY',
      secretAccessKey: 'synthetic-secret',
      sessionToken: 'synthetic-session-token',
      expiration: new Date(now + 30 * 60_000),
    }), { region: 'ap-southeast-1' }, reference.bucket, () => now);

    const result = await signer.sign(reference);
    const url = new URL(result.url);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('60');
    expect(url.searchParams.get('versionId')).toBe(reference.versionId);
    expect(url.searchParams.get('response-content-type')).toBe('image/webp');
    expect(url.searchParams.get('response-content-disposition')).toBe('inline');
    expect(url.searchParams.get('X-Amz-Credential')).toContain('SYNTHETIC_ACCESS_KEY');
    expect(url.searchParams.get('X-Amz-Security-Token')).toBe('synthetic-session-token');
    expect(result.expiresAt).toBe('2026-11-20T12:01:00.000Z');
  });

  it('caps the URL lifetime at the remaining temporary credential lifetime', async () => {
    const signer = new S3VersionedMediaReadUrlSigner(async () => ({
      accessKeyId: 'SYNTHETIC_ACCESS_KEY',
      secretAccessKey: 'synthetic-secret',
      sessionToken: 'synthetic-session-token',
      expiration: new Date(now + 25_000),
    }), { region: 'ap-southeast-1' }, reference.bucket, () => now);

    const result = await signer.sign(reference);
    expect(new URL(result.url).searchParams.get('X-Amz-Expires')).toBe('25');
    expect(result.expiresAt).toBe('2026-11-20T12:00:25.000Z');
  });

  it('reports the precise second-aligned expiration used in the SigV4 URL', async () => {
    const signer = new S3VersionedMediaReadUrlSigner(async () => ({
      accessKeyId: 'SYNTHETIC_ACCESS_KEY',
      secretAccessKey: 'synthetic-secret',
      sessionToken: 'synthetic-session-token',
      expiration: new Date(now + 30 * 60_000),
    }), { region: 'ap-southeast-1' }, reference.bucket, () => now + 321);

    const result = await signer.sign(reference);
    const url = new URL(result.url);
    expect(url.searchParams.get('X-Amz-Date')).toBe('20261120T120000Z');
    expect(result.expiresAt).toBe('2026-11-20T12:01:00.000Z');
  });

  it('rejects unconfigured buckets, null versions, and temporary credentials without expiry', async () => {
    const provider = jest.fn().mockResolvedValue({
      accessKeyId: 'SYNTHETIC_ACCESS_KEY', secretAccessKey: 'synthetic-secret',
      sessionToken: 'synthetic-session-token', expiration: new Date(now + 60_000),
    });
    const signer = new S3VersionedMediaReadUrlSigner(provider,
      { region: 'ap-southeast-1' }, reference.bucket, () => now);

    await expect(signer.sign({ ...reference, bucket: 'other-private-bucket' }))
      .rejects.toThrow('signing details are invalid');
    await expect(signer.sign({ ...reference, versionId: 'null' }))
      .rejects.toThrow('signing details are invalid');
    expect(provider).not.toHaveBeenCalled();

    const missingExpiry = new S3VersionedMediaReadUrlSigner(async () => ({
      accessKeyId: 'SYNTHETIC_ACCESS_KEY', secretAccessKey: 'synthetic-secret',
      sessionToken: 'synthetic-session-token',
    }), { region: 'ap-southeast-1' }, reference.bucket, () => now);
    await expect(missingExpiry.sign(reference)).rejects.toThrow('signing details are invalid');
  });
});
