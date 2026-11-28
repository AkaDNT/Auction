export function parseListingMediaReceiptQueueUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('MEDIA_RECEIPT_QUEUE_URL must be an HTTPS URL without credentials, query, or fragment.');
  }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.search || url.hash ||
    url.pathname === '/' || url.pathname.endsWith('/')) {
    throw new Error('MEDIA_RECEIPT_QUEUE_URL must be an HTTPS URL without credentials, query, or fragment.');
  }
  return url.toString();
}
