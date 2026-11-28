import { ListingNotFoundError, ListingSessionUnavailableError } from './listing-command.errors';
import type { ListingUnitOfWork } from './listing-unit-of-work';

export type ListingMediaVariant = 'thumbnail' | 'detail';

export type ListingMediaObjectReference = {
  bucket: string;
  key: string;
  versionId: string;
};

export type OwnListingMediaAsset = {
  assetId: string;
  position: number;
  variants: Record<ListingMediaVariant, ListingMediaObjectReference>;
};

export type OwnListingMediaSnapshot = {
  listingId: string;
  version: string;
  manifestRevision: string;
  items: OwnListingMediaAsset[];
};

export type SignedListingMediaVariant = {
  url: string;
  expiresAt: string;
};

export type OwnListingMediaResult = Omit<OwnListingMediaSnapshot, 'items'> & {
  items: Array<{
    assetId: string;
    position: number;
    variants: Record<ListingMediaVariant, SignedListingMediaVariant>;
  }>;
};

export interface ListingMediaReadUrlSigner {
  sign(reference: ListingMediaObjectReference): Promise<SignedListingMediaVariant>;
}

export class ReadOwnListingMedia {
  constructor(
    private readonly unitOfWork: ListingUnitOfWork,
    private readonly signer: ListingMediaReadUrlSigner,
  ) {}

  async execute(userId: string, listingId: string): Promise<OwnListingMediaResult> {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuid.test(userId) || !uuid.test(listingId)) throw new ListingNotFoundError();

    const snapshot = await this.unitOfWork.execute(async transaction => {
      if (!await transaction.isAccountActive(userId)) throw new ListingSessionUnavailableError();
      return transaction.readOwnListingMedia(userId, listingId);
    });
    if (!snapshot) throw new ListingNotFoundError();

    const items = await Promise.all(snapshot.items.map(async item => ({
      assetId: item.assetId,
      position: item.position,
      variants: {
        thumbnail: await this.signer.sign(item.variants.thumbnail),
        detail: await this.signer.sign(item.variants.detail),
      },
    })));

    return { ...snapshot, items };
  }
}
