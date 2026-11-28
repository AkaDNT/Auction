export type IdentityTokenCipherOperation = 'encrypt' | 'decrypt';

/** Safe application error metadata for a token-cipher provider failure. */
export class IdentityTokenCipherFailure extends Error {
  readonly dependency = 'aws_kms' as const;

  constructor(readonly operation: IdentityTokenCipherOperation, readonly durationMs: number) {
    super(`Identity token ${operation} failed.`);
    this.name = 'IdentityTokenCipherFailure';
  }
}
