export type ListingSuspensionCommand = {
  testData: true;
  reason: string;
};

export type ListingSuspensionResult = {
  listingId: string;
  status: 'SUSPENDED';
  version: string;
  auctionHandoff: 'PENDING';
};

export type SuspendListingInput = {
  credential: string;
  csrfToken: string;
  origin: string;
  idempotencyKey: string;
  listingId: string;
  command: ListingSuspensionCommand;
  requestHash: string;
};

export interface ListingSuspensionStore {
  suspend(input: SuspendListingInput): Promise<ListingSuspensionResult>;
}

export class InvalidListingSuspensionInputError extends Error {
  constructor() {
    super('The listing suspension input is invalid.');
    this.name = 'InvalidListingSuspensionInputError';
  }
}

export class ListingSuspensionForbiddenError extends Error {
  constructor() {
    super('The current session cannot suspend this listing.');
    this.name = 'ListingSuspensionForbiddenError';
  }
}

export class ListingSuspensionConflictError extends Error {
  constructor() {
    super('The listing cannot be suspended from its current state.');
    this.name = 'ListingSuspensionConflictError';
  }
}
