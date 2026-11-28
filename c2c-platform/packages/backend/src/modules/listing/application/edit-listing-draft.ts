import { createHash } from 'node:crypto';

import { SellerCommandForbiddenError } from '../../seller/application/seller-command.errors';
import type { ListingUnitOfWork } from './listing-unit-of-work';
import { ListingNotFoundError } from './listing-command.errors';
import { InvalidListingInputError, parseEditListingDraft } from './parse-listing-command';

export type EditListingDraftResult = {
  listingId: string;
  status: 'DRAFT' | 'REJECTED';
  version: string;
  currentContentVersion: string;
};

export class EditListingDraft {
  constructor(private readonly unitOfWork: ListingUnitOfWork, private readonly configuredOrigin: string) {}

  async execute(credential: string, origin: unknown, csrf: unknown, idempotencyKey: string,
    listingId: string, body: unknown): Promise<EditListingDraftResult> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(listingId) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
      throw new InvalidListingInputError();
    }
    const input = parseEditListingDraft(body);
    const hash = createHash('sha256').update(JSON.stringify({ listingId, ...input })).digest('hex');
    return this.unitOfWork.execute(async transaction => {
      const actorId = await transaction.owner(credential);
      const prior = await transaction.reserveCommand(actorId, 'listing.edit', idempotencyKey, hash);
      await transaction.authorize(credential, origin, csrf, this.configuredOrigin);
      if (!await transaction.isSellerEligible(actorId)) throw new SellerCommandForbiddenError();
      if (!await transaction.isListingOwner(actorId, listingId)) throw new ListingNotFoundError();
      if (prior !== null) return prior as EditListingDraftResult;
      const result = await transaction.editDraft(actorId, listingId, input);
      await transaction.completeCommand(actorId, 'listing.edit', idempotencyKey, listingId, result);
      return result;
    });
  }
}
