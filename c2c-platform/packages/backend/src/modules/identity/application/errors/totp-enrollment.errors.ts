export class TotpCodeRejectedError extends Error {
  readonly code = 'TOTP_CODE_REJECTED';
  constructor() { super('TOTP code was rejected.'); this.name = 'TotpCodeRejectedError'; }
}

export class TotpAlreadyEnrolledError extends Error {
  readonly code = 'TOTP_ALREADY_ENROLLED';
  constructor() { super('TOTP is already enrolled.'); this.name = 'TotpAlreadyEnrolledError'; }
}
