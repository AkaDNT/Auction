import 'server-only';

const maxInternalResponseBytes = 16 * 1024;

export async function readInternalJson(response: Response): Promise<unknown> {
  const mediaType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    await response.body?.cancel();
    throw new Error('Internal response is not JSON.');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Internal response body is missing.');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.byteLength;
      if (size > maxInternalResponseBytes) {
        await reader.cancel();
        throw new Error('Internal response exceeds the byte limit.');
      }
      chunks.push(result.value);
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    return JSON.parse(text);
  } finally { reader.releaseLock(); }
}
