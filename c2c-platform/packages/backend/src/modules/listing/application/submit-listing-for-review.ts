import { createHash } from 'node:crypto';

import { SellerCommandForbiddenError } from '../../seller/application/seller-command.errors';
import { InvalidListingInputError, parseSubmitListingForReview } from './parse-listing-command';
import { ListingCommandConflictError, ListingNotFoundError } from './listing-command.errors';
import type { ListingUnitOfWork } from './listing-unit-of-work';

export type SubmitListingForReviewResult = {
  listingId: string;
  status: 'PENDING_REVIEW';
  version: string;
  currentContentVersion: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class SubmitListingForReview {
  constructor(private readonly unitOfWork: ListingUnitOfWork, private readonly configuredOrigin: string) {}

  async execute(credential: string, origin: unknown, csrf: unknown, idempotencyKey: string,
    listingId: string, body: unknown): Promise<SubmitListingForReviewResult> {
    if (!UUID.test(listingId) || !UUID.test(idempotencyKey)) throw new InvalidListingInputError();
    const input = parseSubmitListingForReview(body);
    const requestHash = createHash('sha256').update(JSON.stringify({ listingId, ...input })).digest('hex');

    return this.unitOfWork.execute(async transaction => {
      const actorId = await transaction.owner(credential);
      const prior = await transaction.reserveCommand(actorId, 'listing.submit', idempotencyKey, requestHash);
      const authorizedActor = await transaction.authorize(credential, origin, csrf, this.configuredOrigin);
      if (authorizedActor !== actorId) throw new ListingCommandConflictError();
      if (!await transaction.isSellerEligible(actorId)) throw new SellerCommandForbiddenError();
      if (!await transaction.isListingOwner(actorId, listingId)) throw new ListingNotFoundError();
      if (prior !== null) return prior as SubmitListingForReviewResult;

      const result = await transaction.submitListingForReview(actorId, listingId, input);
      await transaction.completeCommand(actorId, 'listing.submit', idempotencyKey, listingId, result);
      return result;
    });
  }
}
