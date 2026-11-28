export class InvalidSessionCsrfError extends Error {
  readonly code = 'INVALID_SESSION_CSRF';
  constructor() { super('CSRF verification failed.'); this.name = 'InvalidSessionCsrfError'; }
}
