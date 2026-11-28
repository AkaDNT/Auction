export type VersionedListingMediaSource = {
  bucket: string;
  key: string;
  versionId: string;
  expectedBytes: number;
  expectedSha256: string;
};

export interface ListingMediaSourceDownloader {
  download(source: VersionedListingMediaSource, signal?: AbortSignal): Promise<Buffer>;
}
