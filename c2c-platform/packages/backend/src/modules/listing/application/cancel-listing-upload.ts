import { createHash } from 'node:crypto';

import type { ListingUnitOfWork } from './listing-unit-of-work';
import { InvalidListingInputError } from './parse-listing-command';
import { ListingCommandConflictError, ListingNotFoundError } from './listing-command.errors';

export type CancelListingUploadResult = {
  listingId: string;
  intentId: string;
  state: 'CANCELLED';
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPERATION = 'listing.media.cancel-upload';

function parseCommand(value: unknown): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 0) {
    throw new InvalidListingInputError();
  }
}

function isResult(value: unknown, listingId: string, intentId: string): value is CancelListingUploadResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  return Object.keys(result).length === 3 && result.listingId === listingId && result.intentId === intentId &&
    result.state === 'CANCELLED';
}

export class CancelListingUpload {
  constructor(private readonly unitOfWork: ListingUnitOfWork, private readonly configuredOrigin: string) {}

  async execute(credential: string, origin: unknown, csrf: unknown, idempotencyKey: string,
    listingId: string, intentId: string, body: unknown): Promise<CancelListingUploadResult> {
    if (!UUID.test(listingId) || !UUID.test(intentId) || !UUID.test(idempotencyKey)) {
      throw new InvalidListingInputError();
    }
    parseCommand(body);
    const requestHash = createHash('sha256').update(JSON.stringify({ listingId, intentId })).digest('hex');

    return this.unitOfWork.execute(async transaction => {
      const actorId = await transaction.owner(credential);
      const prior = await transaction.reserveCommand(actorId, OPERATION, idempotencyKey, requestHash);
      const authorizedActor = await transaction.authorize(credential, origin, csrf, this.configuredOrigin);
      if (authorizedActor !== actorId) throw new ListingCommandConflictError();
      if (!await transaction.isListingOwner(actorId, listingId)) throw new ListingNotFoundError();
      if (prior !== null) {
        if (!isResult(prior, listingId, intentId)) throw new ListingCommandConflictError();
        return prior;
      }

      await transaction.cancelListingUpload(actorId, listingId, intentId);
      const result: CancelListingUploadResult = { listingId, intentId, state: 'CANCELLED' };
      await transaction.completeCommand(actorId, OPERATION, idempotencyKey, intentId, result,
        'listing.media_upload_intent');
      return result;
    });
  }
}
