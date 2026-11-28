export class InvalidIdentityTokenError extends Error {
  readonly code = 'INVALID_IDENTITY_TOKEN';
  constructor() { super('Identity token is invalid.'); this.name = 'InvalidIdentityTokenError'; }
}

export class IdentityProviderUnavailableError extends Error {
  readonly code = 'IDENTITY_PROVIDER_UNAVAILABLE';
  constructor() { super('Identity provider is unavailable.'); this.name = 'IdentityProviderUnavailableError'; }
}

export class IdentityVerifierConfigurationError extends Error {
  readonly code = 'IDENTITY_VERIFIER_CONFIGURATION_ERROR';

  constructor() {
    super('Identity verifier configuration is invalid.');
    this.name = 'IdentityVerifierConfigurationError';
  }
}
