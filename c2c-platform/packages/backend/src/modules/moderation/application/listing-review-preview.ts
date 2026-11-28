export type ListingReviewPreviewObjectReference = {
  bucket: string;
  key: string;
  versionId: string;
};

export type ListingReviewPreviewImageSnapshot = {
  assetId: string;
  position: number;
  thumbnail: ListingReviewPreviewObjectReference;
  detail: ListingReviewPreviewObjectReference;
};

export type ListingReviewPreviewSnapshot = {
  listingId: string;
  listingVersion: string;
  manifestId: string;
  manifestRevision: string;
  submittedAt: string;
  title: string;
  description: string;
  categoryCode: string;
  conditionCode: string;
  images: ListingReviewPreviewImageSnapshot[];
};

export type ReadListingReviewPreviewInput = {
  credential: string;
  csrfToken: string;
  origin: string;
  listingId: string;
  version: string;
};

export interface ListingReviewPreviewReader {
  readSnapshot(input: ReadListingReviewPreviewInput): Promise<ListingReviewPreviewSnapshot>;
  assertSnapshotCurrent(input: ReadListingReviewPreviewInput, snapshot: ListingReviewPreviewSnapshot): Promise<void>;
}

export interface ListingReviewPreviewMediaSigner {
  sign(reference: ListingReviewPreviewObjectReference): Promise<{ url: string; expiresAt: string }>;
}

export class ListingReviewPreviewForbiddenError extends Error {
  constructor() {
    super('The current session cannot preview this listing.');
    this.name = 'ListingReviewPreviewForbiddenError';
  }
}

export class ListingReviewPreviewNotFoundError extends Error {
  constructor() {
    super('The submitted listing version was not found.');
    this.name = 'ListingReviewPreviewNotFoundError';
  }
}

export class ListingReviewPreviewUnavailableError extends Error {
  constructor() {
    super('The submitted listing preview is temporarily unavailable.');
    this.name = 'ListingReviewPreviewUnavailableError';
  }
}

export class InvalidListingReviewPreviewInputError extends Error {
  constructor() {
    super('The listing preview input is invalid.');
    this.name = 'InvalidListingReviewPreviewInputError';
  }
}
