import type { CreateListingDraftInput } from './parse-listing-command';
import { createHash } from 'node:crypto';
import type { ListingUnitOfWork } from './listing-unit-of-work';
import { parseCreateListingDraft, InvalidListingInputError } from './parse-listing-command';
import { SellerCommandForbiddenError } from '../../seller/application/seller-command.errors';
import { ListingCommandConflictError } from './listing-command.errors';

export type CreateListingDraftResult = { listingId: string; status: 'DRAFT'; version: string };

export class CreateListingDraft {
  constructor(private readonly unitOfWork: ListingUnitOfWork, private readonly configuredOrigin: string) {}

  async execute(credential: string, origin: unknown, csrf: unknown, idempotencyKey: string,
    body: unknown): Promise<CreateListingDraftResult> {
    const input = parseCreateListingDraft(body);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
      throw new InvalidListingInputError();
    }
    const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return this.unitOfWork.execute(async transaction => {
      const actorId = await transaction.owner(credential);
      const prior = await transaction.reserveCommand(actorId, 'listing.create', idempotencyKey, hash);
      const authorizedActor = await transaction.authorize(credential, origin, csrf, this.configuredOrigin);
      if (authorizedActor !== actorId) throw new ListingCommandConflictError();
      if (!await transaction.isSellerEligible(actorId)) throw new SellerCommandForbiddenError();
      if (prior !== null) return prior as CreateListingDraftResult;
      const result = await transaction.createDraft(actorId, input);
      await transaction.completeCommand(actorId, 'listing.create', idempotencyKey, result.listingId, result);
      return result;
    });
  }
}

export type { CreateListingDraftInput };
