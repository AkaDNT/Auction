export class SellerCommandForbiddenError extends Error {
  readonly code = 'FORBIDDEN';

  constructor() {
    super('The seller command is not permitted.');
    this.name = 'SellerCommandForbiddenError';
  }
}
