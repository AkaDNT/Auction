export class InvalidLoginAttemptError extends Error {
  readonly code = 'INVALID_LOGIN_ATTEMPT';
  constructor() {
    super('Login attempt is invalid or expired.');
    this.name = 'InvalidLoginAttemptError';
  }
}
