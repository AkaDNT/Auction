import {
  InvalidListingReviewPreviewInputError,
  ListingReviewPreviewUnavailableError,
  type ListingReviewPreviewMediaSigner,
  type ListingReviewPreviewReader,
  type ReadListingReviewPreviewInput,
} from './listing-review-preview';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITIVE_BIGINT = /^[1-9][0-9]{0,18}$/;
const POSTGRES_BIGINT_MAX = 9_223_372_036_854_775_807n;

export type ListingReviewPreviewResult = {
  listingId: string;
  listingVersion: string;
  manifestRevision: string;
  submittedAt: string;
  title: string;
  description: string;
  categoryCode: string;
  conditionCode: string;
  images: Array<{
    assetId: string;
    position: number;
    thumbnail: { url: string; expiresAt: string };
    detail: { url: string; expiresAt: string };
  }>;
};

export class ReadListingReviewPreview {
  constructor(
    private readonly reader: ListingReviewPreviewReader,
    private readonly signer: ListingReviewPreviewMediaSigner,
  ) {}

  async execute(input: ReadListingReviewPreviewInput): Promise<ListingReviewPreviewResult> {
    if (!UUID.test(input.listingId) || !POSITIVE_BIGINT.test(input.version) ||
        BigInt(input.version) > POSTGRES_BIGINT_MAX) {
      throw new InvalidListingReviewPreviewInputError();
    }

    const snapshot = await this.reader.readSnapshot(input);
    let images: ListingReviewPreviewResult['images'];
    try {
      images = await Promise.all(snapshot.images.map(async image => ({
        assetId: image.assetId,
        position: image.position,
        thumbnail: await this.signer.sign(image.thumbnail),
        detail: await this.signer.sign(image.detail),
      })));
    } catch {
      throw new ListingReviewPreviewUnavailableError();
    }

    await this.reader.assertSnapshotCurrent(input, snapshot);
    return {
      listingId: snapshot.listingId,
      listingVersion: snapshot.listingVersion,
      manifestRevision: snapshot.manifestRevision,
      submittedAt: snapshot.submittedAt,
      title: snapshot.title,
      description: snapshot.description,
      categoryCode: snapshot.categoryCode,
      conditionCode: snapshot.conditionCode,
      images,
    };
  }
}
