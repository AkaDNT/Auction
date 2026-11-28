export type ListingMediaVariantWrite = {
  assetId: string;
  processorVersion: string;
  name: 'thumbnail' | 'display';
  bytes: Buffer;
  sha256: string;
  width: number;
  height: number;
};

export type StoredListingMediaVariant = Omit<ListingMediaVariantWrite, 'bytes'> & {
  bucket: string;
  key: string;
  versionId: string;
  sizeBytes: number;
};

export interface ListingMediaVariantWriter {
  write(variant: ListingMediaVariantWrite, signal?: AbortSignal): Promise<StoredListingMediaVariant>;
}
