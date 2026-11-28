import { createHash } from 'node:crypto';

import { SellerCommandForbiddenError } from '../../seller/application/seller-command.errors';
import type { ListingUnitOfWork } from './listing-unit-of-work';
import { ListingCommandConflictError, ListingUploadUnavailableError } from './listing-command.errors';
import { InvalidListingInputError, parseReserveListingUpload } from './parse-listing-command';

export type ListingUploadReservation = {
  intentId: string;
  expiresAt: string;
};

export type ListingUploadSigningDetails = ListingUploadReservation & {
  bucket: string;
  key: string;
  sizeBytes: number;
  contentType: 'image/jpeg' | 'image/png' | 'image/webp';
  sha256: string;
};

export type UploadCapability = {
  url: string;
  method: 'PUT';
  headers: Record<string, string>;
  expiresAt: string;
};

export interface UploadCapabilitySigner {
  sign(details: ListingUploadSigningDetails): Promise<UploadCapability>;
}

export type ReserveListingUploadResult = ListingUploadReservation & {
  capability: UploadCapability | null;
};

export class ListingUploadQuotaExceededError extends Error {
  readonly code = 'LISTING_UPLOAD_QUOTA_EXCEEDED';
  constructor() {
    super('The listing upload quota has been reached.');
    this.name = 'ListingUploadQuotaExceededError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPERATION = 'listing.media.reserve';

function isReservation(value: unknown): value is ListingUploadReservation {
  if (!value || typeof value !== 'object') return false;
  const result = value as Record<string, unknown>;
  return typeof result.intentId === 'string' && UUID.test(result.intentId) &&
    typeof result.expiresAt === 'string' && !Number.isNaN(Date.parse(result.expiresAt));
}

export class ReserveListingUpload {
  constructor(
    private readonly unitOfWork: ListingUnitOfWork,
    private readonly signer: UploadCapabilitySigner,
    private readonly configuredOrigin: string,
    private readonly quarantineBucket: string,
  ) {}

  async execute(
    credential: string,
    origin: unknown,
    csrf: unknown,
    idempotencyKey: string,
    listingId: string,
    body: unknown,
  ): Promise<ReserveListingUploadResult> {
    if (!UUID.test(listingId) || !UUID.test(idempotencyKey)) {
      throw new InvalidListingInputError();
    }
    const input = parseReserveListingUpload(body);
    if (!this.quarantineBucket.trim()) throw new ListingUploadUnavailableError();
    const requestHash = createHash('sha256')
      .update(JSON.stringify({ listingId, ...input }))
      .digest('hex');

    const reservation = await this.unitOfWork.execute(async transaction => {
      const actorId = await transaction.owner(credential);
      const prior = await transaction.reserveCommand(actorId, OPERATION, idempotencyKey, requestHash);
      if (prior === null) await transaction.lockUploadQuota(actorId);
      const authorizedActor = await transaction.authorize(credential, origin, csrf, this.configuredOrigin);
      if (authorizedActor !== actorId) throw new ListingCommandConflictError();
      if (!await transaction.isSellerEligible(actorId)) throw new SellerCommandForbiddenError();
      if (prior !== null) {
        if (!isReservation(prior)) throw new ListingCommandConflictError();
        return prior;
      }

      const created = await transaction.reserveUploadIntent(actorId, listingId, input, this.quarantineBucket);
      await transaction.completeCommand(actorId, OPERATION, idempotencyKey, created.intentId, created,
        'listing.media_upload_intent');
      return created;
    });

    const signingDetails = await this.unitOfWork.execute(async transaction => {
      const authorizedActor = await transaction.authorize(credential, origin, csrf, this.configuredOrigin);
      if (!await transaction.isSellerEligible(authorizedActor)) throw new SellerCommandForbiddenError();
      return transaction.readUploadSigningDetails(authorizedActor, reservation.intentId);
    });
    let capability: UploadCapability | null = null;
    try {
      capability = signingDetails ? await this.signer.sign(signingDetails) : null;
    } catch (error) {
      throw new ListingUploadUnavailableError(error);
    }
    return { ...reservation, capability };
  }
}
