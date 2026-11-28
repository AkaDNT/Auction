import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { InvalidListingImageError, IsolatedSharpImageDecoder } from './sharp-image-decoder';

describe('IsolatedSharpImageDecoder', () => {
  const decoder = new IsolatedSharpImageDecoder();

  it('decodes real JPEG input and creates bounded WebP variants without upscaling', async () => {
    const source = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: '#336699' } })
      .jpeg().toBuffer();

    const result = await decoder.decode(source);

    expect(result.detectedContentType).toBe('image/jpeg');
    expect(result.width).toBe(2000);
    expect(result.height).toBe(1000);
    expect(result.variants.map(({ name, width, height }) => ({ name, width, height }))).toEqual([
      { name: 'thumbnail', width: 480, height: 240 },
      { name: 'display', width: 1600, height: 800 },
    ]);
    for (const variant of result.variants) {
      const metadata = await sharp(variant.bytes).metadata();
      expect(metadata.format).toBe('webp');
      expect(metadata.exif).toBeUndefined();
      expect(metadata.icc).toBeUndefined();
    }
    expect(result.variants.reduce((total, variant) => total + variant.bytes.length, 0)).toBeLessThanOrEqual(8 * 1024 * 1024);
  });

  it.each(['png', 'webp'] as const)('accepts real %s input and normalizes it to WebP variants', async (format) => {
    const pipeline = sharp({ create: { width: 80, height: 40, channels: 3, background: '#336699' } });
    const source = format === 'png' ? await pipeline.png().toBuffer() : await pipeline.webp().toBuffer();

    const result = await decoder.decode(source);

    expect(result.detectedContentType).toBe(`image/${format}`);
    expect(result.width).toBe(80);
    expect(result.height).toBe(40);
    expect(result.variants).toHaveLength(2);
    for (const variant of result.variants) {
      expect((await sharp(variant.bytes).metadata()).format).toBe('webp');
    }
  });

  it('rejects real animated WebP input rather than flattening multiple frames', async () => {
    const frames = await Promise.all(['#336699', '#993366'].map((background) =>
      sharp({ create: { width: 16, height: 12, channels: 3, background } }).png().toBuffer(),
    ));
    const source = await sharp(frames, { join: { animated: true } })
      .webp({ delay: [100, 100] })
      .toBuffer();
    expect((await sharp(source).metadata()).pages).toBe(2);

    await expect(decoder.decode(source)).rejects.toBeInstanceOf(InvalidListingImageError);
  });

  it('preserves PNG transparency in normalized WebP variants', async () => {
    const source = await sharp({
      create: { width: 24, height: 12, channels: 4, background: { r: 32, g: 96, b: 160, alpha: 0.5 } },
    }).png().toBuffer();

    const result = await decoder.decode(source);

    for (const variant of result.variants) {
      expect((await sharp(variant.bytes).metadata()).hasAlpha).toBe(true);
    }
  });

  it('applies EXIF orientation and strips orientation metadata from the variants', async () => {
    const source = await sharp({ create: { width: 120, height: 60, channels: 3, background: '#663399' } })
      .jpeg().withMetadata({ orientation: 6 }).toBuffer();

    const result = await decoder.decode(source);

    expect(result.width).toBe(60);
    expect(result.height).toBe(120);
    const metadata = await sharp(result.variants[0].bytes).metadata();
    expect(metadata.orientation).toBeUndefined();
    expect(metadata.exif).toBeUndefined();
  });

  it.each([
    ['malformed bytes', Buffer.from('not an image')],
    ['truncated JPEG', Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
  ])('rejects %s as invalid image data', async (_label, source) => {
    await expect(decoder.decode(source)).rejects.toBeInstanceOf(InvalidListingImageError);
  });

  it('rejects input larger than the upload byte limit before starting the decoder', async () => {
    await expect(decoder.decode(Buffer.alloc(8 * 1024 * 1024 + 1)))
      .rejects.toBeInstanceOf(InvalidListingImageError);
  });

  it('rejects images exceeding the decoded-pixel limit', async () => {
    const source = await sharp({ create: { width: 5001, height: 5000, channels: 3, background: '#123456' } })
      .png().toBuffer();
    await expect(decoder.decode(source)).rejects.toBeInstanceOf(InvalidListingImageError);
  });

  it('returns both variants through the child IPC channel at the 24 MP input boundary', async () => {
    const width = 6000;
    const height = 4000;
    const raw = randomBytes(width * height * 3);
    const source = await sharp(raw, { raw: { width, height, channels: 3 }, limitInputPixels: width * height })
      .jpeg({ quality: 15, chromaSubsampling: '4:2:0' })
      .toBuffer();

    expect(source.length).toBeLessThanOrEqual(8 * 1024 * 1024);

    const result = await decoder.decode(source);

    expect({ width: result.width, height: result.height }).toEqual({ width, height });
    expect(result.variants.map(({ name, width: variantWidth, height: variantHeight }) => ({
      name, width: variantWidth, height: variantHeight,
    }))).toEqual([
      { name: 'thumbnail', width: 480, height: 320 },
      { name: 'display', width: 1600, height: 1067 },
    ]);
  });

  it('kills a decoder child that exceeds the configured wall-clock timeout', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'auction-image-decoder-'));
    const pidFile = join(directory, 'child.pid');
    const decoder = new IsolatedSharpImageDecoder({
      childPath: require.resolve('./sharp-image-decoder-timeout-fixture.cjs'), childArguments: [pidFile], timeoutMs: 2_000,
    });
    try {
      await expect(decoder.decode(Buffer.from('fixture')))
        .rejects.toThrow('Image processing is temporarily unavailable.');
      const childPid = Number(await readFile(pidFile, 'utf8'));
      let isAlive = true;
      for (let attempt = 0; attempt < 40 && isAlive; attempt += 1) {
        try { process.kill(childPid, 0); } catch { isAlive = false; }
        if (isAlive) await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect(isAlive).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
