export class ListingCommandConflictError extends Error {
  readonly code = 'COMMAND_CONFLICT';
  constructor() { super('Listing command conflicts with an earlier request or current state.'); this.name = 'ListingCommandConflictError'; }
}

export class ListingSessionUnavailableError extends Error {
  readonly code = 'INVALID_SESSION';
  constructor() { super('The listing session is no longer active.'); this.name = 'ListingSessionUnavailableError'; }
}

export class ListingNotFoundError extends Error {
  readonly code = 'LISTING_NOT_FOUND';
  constructor() { super('Listing was not found.'); this.name = 'ListingNotFoundError'; }
}

export class ListingUploadUnavailableError extends Error {
  readonly code = 'LISTING_UPLOAD_UNAVAILABLE';
  constructor(cause?: unknown) {
    super('Listing uploads are temporarily unavailable.', cause === undefined ? undefined : { cause });
    this.name = 'ListingUploadUnavailableError';
  }
}
