import type { SellerEligibilityReader } from '../../seller/application/seller-eligibility-reader';
import type { CreateListingDraftInput } from './parse-listing-command';
import type { CreateListingDraftResult } from './create-listing-draft';
import type { OwnListingPage, OwnListingsCursor } from './list-own-listings';
import type { EditListingDraftInput } from './parse-listing-command';
import type { EditListingDraftResult } from './edit-listing-draft';
import type { ReserveListingUploadInput } from './parse-listing-command';
import type { ListingUploadReservation, ListingUploadSigningDetails } from './reserve-listing-upload';
import type { SetListingMediaInput } from './parse-listing-command';
import type { SetListingMediaResult } from './set-listing-media';
import type { OwnListingMediaSnapshot } from './read-own-listing-media';
import type { OwnListingUploadStatusesSnapshot } from './read-own-listing-upload-statuses';
import type { CancelListingUploadResult } from './cancel-listing-upload';
import type { SubmitListingForReviewInput } from './parse-listing-command';
import type { SubmitListingForReviewResult } from './submit-listing-for-review';

/**
 * Transaction-scoped capabilities available to Listing use cases.
 * Callers must reserve idempotency first, then check accounts in UUID order,
 * before acquiring seller/listing/entitlement/auction locks.
 */
export type ListingTransaction = SellerEligibilityReader & {
  isAccountActive(userId: string): Promise<boolean>;
  owner(credential: string): Promise<string>;
  authorize(credential: string, origin: unknown, csrf: unknown, configuredOrigin: string): Promise<string>;
  reserveCommand(actorId: string, operation: string, key: string, hash: string): Promise<unknown | null>;
  createDraft(actorId: string, input: CreateListingDraftInput): Promise<CreateListingDraftResult>;
  completeCommand(actorId: string, operation: string, key: string, resourceId: string, result: unknown,
    resourceType?: string): Promise<void>;
  listOwnListings(actorId: string, limit: number, cursor: OwnListingsCursor | null): Promise<OwnListingPage>;
  isListingOwner(actorId: string, listingId: string): Promise<boolean>;
  editDraft(actorId: string, listingId: string, input: EditListingDraftInput): Promise<EditListingDraftResult>;
  submitListingForReview(actorId: string, listingId: string,
    input: SubmitListingForReviewInput): Promise<SubmitListingForReviewResult>;
  lockUploadQuota(actorId: string): Promise<void>;
  reserveUploadIntent(actorId: string, listingId: string, input: ReserveListingUploadInput,
    quarantineBucket: string): Promise<ListingUploadReservation>;
  readUploadSigningDetails(actorId: string, intentId: string): Promise<ListingUploadSigningDetails | null>;
  setListingMedia(actorId: string, listingId: string, input: SetListingMediaInput): Promise<SetListingMediaResult>;
  readOwnListingMedia(actorId: string, listingId: string): Promise<OwnListingMediaSnapshot | null>;
  readOwnListingUploadStatuses(actorId: string, listingId: string): Promise<OwnListingUploadStatusesSnapshot | null>;
  cancelListingUpload(actorId: string, listingId: string, intentId: string): Promise<CancelListingUploadResult>;
};
