export class IdentityAccountNotActiveError extends Error {
  readonly code = 'IDENTITY_ACCOUNT_NOT_ACTIVE';

  constructor() {
    super('Identity account is not active.');
    this.name = 'IdentityAccountNotActiveError';
  }
}
