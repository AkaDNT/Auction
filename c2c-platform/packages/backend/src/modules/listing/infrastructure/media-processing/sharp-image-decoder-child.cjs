const sharp = require('sharp');

const MAX_PIXELS = 24_000_000;
const MAX_VARIANTS_BYTES = 8 * 1024 * 1024;
const MIME_TYPES = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const PROCESSOR_VERSION = 'sharp-0.35.5-webp-q80-v1';

function sendMessage(message) {
  return new Promise((resolve, reject) => {
    if (typeof process.send !== 'function') {
      reject(new Error('Decoder IPC channel is unavailable.'));
      return;
    }
    process.send(message, error => error ? reject(error) : resolve());
  });
}

async function processSource(source) {
  const image = sharp(source, { failOn: 'warning', limitInputPixels: MAX_PIXELS, pages: 1 });
  const metadata = await image.metadata();
  if (!Object.hasOwn(MIME_TYPES, metadata.format) || (metadata.pages ?? 1) !== 1 ||
      !metadata.width || !metadata.height || metadata.width * metadata.height > MAX_PIXELS) {
    throw new Error('Invalid image input.');
  }

  const oriented = metadata.autoOrient ?? { width: metadata.width, height: metadata.height };
  const variants = [];
  for (const [name, size] of [['thumbnail', 480], ['display', 1600]]) {
    const output = await sharp(source, { failOn: 'warning', limitInputPixels: MAX_PIXELS, pages: 1 })
      .rotate()
      .resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer({ resolveWithObject: true });
    const outputMetadata = await sharp(output.data, { failOn: 'warning', limitInputPixels: MAX_PIXELS }).metadata();
    if (outputMetadata.format !== 'webp' || outputMetadata.width !== output.info.width ||
        outputMetadata.height !== output.info.height || outputMetadata.exif || outputMetadata.icc || outputMetadata.xmp) {
      throw new Error('Image variant validation failed.');
    }
    variants.push({ name, bytes: output.data, width: output.info.width, height: output.info.height });
  }
  if (variants.reduce((total, variant) => total + variant.bytes.length, 0) > MAX_VARIANTS_BYTES) {
    throw new Error('Image variants exceed the byte limit.');
  }
  return {
    detectedContentType: MIME_TYPES[metadata.format],
    width: oriented.width,
    height: oriented.height,
    processorVersion: PROCESSOR_VERSION,
    variants,
  };
}

process.once('message', async message => {
  let response;
  try {
    if (!message || !Buffer.isBuffer(message.source) || message.source.length === 0 ||
        message.source.length > 8 * 1024 * 1024) {
      response = { kind: 'INVALID_IMAGE' };
    } else {
      response = { kind: 'OK', result: await processSource(message.source) };
    }
  } catch {
    response = { kind: 'INVALID_IMAGE' };
  }

  try {
    await sendMessage(response);
  } catch {
    process.exitCode = 1;
  } finally {
    process.disconnect?.();
  }
});
