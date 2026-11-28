import { InvalidIdentityTokenError } from './errors/identity-verification.errors';

export function assertFreshStepUp(authenticationTimeSeconds: number, databaseTime: Date): void {
  const authenticatedAt = authenticationTimeSeconds * 1000;
  const now = databaseTime.getTime();
  if (!Number.isSafeInteger(authenticationTimeSeconds) || authenticationTimeSeconds < 0 ||
      !Number.isSafeInteger(authenticatedAt) || !Number.isFinite(now) ||
      now < authenticatedAt || now - authenticatedAt > 300000) throw new InvalidIdentityTokenError();
}
