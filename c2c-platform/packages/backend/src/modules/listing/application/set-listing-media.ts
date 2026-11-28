import { createHash } from 'node:crypto';

import { SellerCommandForbiddenError } from '../../seller/application/seller-command.errors';
import type { ListingUnitOfWork } from './listing-unit-of-work';
import { ListingNotFoundError } from './listing-command.errors';
import { InvalidListingInputError, parseSetListingMedia } from './parse-listing-command';

export type SetListingMediaResult = {
  listingId: string;
  version: string;
  manifestRevision: string;
  assetIds: string[];
};

export class SetListingMedia {
  constructor(private readonly unitOfWork: ListingUnitOfWork, private readonly configuredOrigin: string) {}

  async execute(credential: string, origin: unknown, csrf: unknown, idempotencyKey: string,
    listingId: string, body: unknown): Promise<SetListingMediaResult> {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuid.test(listingId) || !uuid.test(idempotencyKey)) throw new InvalidListingInputError();
    const input = parseSetListingMedia(body);
    const hash = createHash('sha256').update(JSON.stringify({ listingId, ...input })).digest('hex');
    return this.unitOfWork.execute(async transaction => {
      const actorId = await transaction.owner(credential);
      const prior = await transaction.reserveCommand(actorId, 'listing.media.set', idempotencyKey, hash);
      const authorizedActor = await transaction.authorize(credential, origin, csrf, this.configuredOrigin);
      if (authorizedActor !== actorId) throw new InvalidListingInputError();
      if (!await transaction.isSellerEligible(actorId)) throw new SellerCommandForbiddenError();
      if (!await transaction.isListingOwner(actorId, listingId)) throw new ListingNotFoundError();
      if (prior !== null) return prior as SetListingMediaResult;
      const result = await transaction.setListingMedia(actorId, listingId, input);
      await transaction.completeCommand(actorId, 'listing.media.set', idempotencyKey, listingId, result);
      return result;
    });
  }
}
