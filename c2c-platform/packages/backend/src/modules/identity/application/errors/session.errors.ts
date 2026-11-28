export class InvalidSessionError extends Error {
  readonly code = 'INVALID_SESSION';
  constructor() {
    super('Session is invalid or expired.');
    this.name = 'InvalidSessionError';
  }
}

export class SessionRefreshInProgressError extends Error {
  readonly code = 'SESSION_REFRESH_IN_PROGRESS';
  constructor() {
    super('Session refresh is in progress.');
    this.name = 'SessionRefreshInProgressError';
  }
}

export class SessionSignOutInProgressError extends Error {
  readonly code = 'SESSION_SIGN_OUT_IN_PROGRESS';
  constructor() {
    super('Provider sign-out is unresolved.');
    this.name = 'SessionSignOutInProgressError';
  }
}
