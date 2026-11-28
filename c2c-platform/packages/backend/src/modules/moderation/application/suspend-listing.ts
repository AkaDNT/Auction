import { createHash } from 'node:crypto';
import { InvalidListingSuspensionInputError } from './listing-suspension';
import type { ListingSuspensionResult, ListingSuspensionStore } from './listing-suspension';
import { parseListingSuspension } from './parse-listing-suspension';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class SuspendListing {
  constructor(private readonly store: ListingSuspensionStore) {}

  execute(input: {
    credential: string;
    csrfToken: string;
    origin: string;
    idempotencyKey: string;
    listingId: string;
    command: unknown;
  }): Promise<ListingSuspensionResult> {
    if (!UUID.test(input.idempotencyKey) || !UUID.test(input.listingId)) {
      throw new InvalidListingSuspensionInputError();
    }
    const command = parseListingSuspension(input.command);
    const requestHash = createHash('sha256')
      .update(JSON.stringify({ listingId: input.listingId, ...command }))
      .digest('hex');
    return this.store.suspend({ ...input, command, requestHash });
  }
}
