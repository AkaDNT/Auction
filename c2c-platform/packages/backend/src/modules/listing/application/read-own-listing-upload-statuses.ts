import { ListingNotFoundError, ListingSessionUnavailableError } from './listing-command.errors';
import type { ListingUnitOfWork } from './listing-unit-of-work';

export type OwnListingUploadState =
  | 'UPLOAD_PENDING'
  | 'VERIFYING_UPLOAD'
  | 'PROCESSING'
  | 'READY'
  | 'FAILED'
  | 'EXPIRED'
  | 'CANCELLED';

export type OwnListingUploadStatus = {
  intentId: string;
  state: OwnListingUploadState;
  expiresAt: string;
  assetId: string | null;
  position: number | null;
};

export type OwnListingUploadStatusesSnapshot = {
  listingId: string;
  version: string;
  manifestRevision: string;
  uploads: OwnListingUploadStatus[];
};

export class ReadOwnListingUploadStatuses {
  constructor(private readonly unitOfWork: ListingUnitOfWork) {}

  async execute(userId: string, listingId: string): Promise<OwnListingUploadStatusesSnapshot> {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuid.test(userId) || !uuid.test(listingId)) throw new ListingNotFoundError();

    const snapshot = await this.unitOfWork.execute(async transaction => {
      if (!await transaction.isAccountActive(userId)) throw new ListingSessionUnavailableError();
      return transaction.readOwnListingUploadStatuses(userId, listingId);
    });
    if (!snapshot) throw new ListingNotFoundError();
    return snapshot;
  }
}
