export const LISTING_MEDIA_RECEIPT_LONG_POLL_SECONDS = 20;

export function createListingMediaS3ClientOptions(region: string) {
  return {
    region,
    maxAttempts: 2,
    requestHandler: {
      connectionTimeout: 3_000,
      requestTimeout: 15_000,
      socketTimeout: 10_000,
      throwOnRequestTimeout: true,
    },
  };
}

export function createListingMediaSqsClientOptions(region: string) {
  const longPollMs = LISTING_MEDIA_RECEIPT_LONG_POLL_SECONDS * 1_000;
  return {
    region,
    maxAttempts: 2,
    requestHandler: {
      connectionTimeout: 3_000,
      requestTimeout: longPollMs + 10_000,
      socketTimeout: longPollMs + 5_000,
      throwOnRequestTimeout: true,
    },
  };
}
