import { InvalidSessionError } from './errors/session.errors';
import type { VerifiedExternalIdentity } from './ports/identity-token-verifier';
import type { ProviderTokenBundle } from './provider-token-bundle';

export type RefreshLease = { token: string; version: string };
type RefreshTokens = { accessToken: string; idToken: string; refreshToken?: string };

export class RefreshUserSession {
  constructor(private readonly claim: { execute(sessionId: string, userId: string): Promise<RefreshLease | null> }, private readonly load: { execute(sessionId: string, userId: string): Promise<ProviderTokenBundle> },
    private readonly client: { refresh(token: string): Promise<RefreshTokens> }, private readonly verifier: { verifyRefreshPair(id: string, access: string, subject: string): Promise<VerifiedExternalIdentity> },
    private readonly complete: { execute(sessionId: string, userId: string, lease: RefreshLease, tokens: Buffer, expiresAt: Date): Promise<boolean> },
    private readonly invalidateEmail: { execute(userId: string): Promise<void> }) {}
  async execute(sessionId: string, userId: string): Promise<boolean> {
    const lease = await this.claim.execute(sessionId, userId);
    if (!lease) return false;
    const previous = await this.load.execute(sessionId, userId);
    const response = await this.client.refresh(previous.refreshToken);
    const verified = await this.verifier.verifyRefreshPair(response.idToken, response.accessToken, previous.subject);
    if (verified.provider !== previous.provider) throw new InvalidSessionError();
    if (!verified.emailVerified) {
      await this.invalidateEmail.execute(userId);
      throw new InvalidSessionError();
    }
    // This exact immutable token string has just passed signature and mandatory-exp verification.
    const claims = JSON.parse(Buffer.from(response.accessToken.split('.')[1], 'base64url').toString('utf8')) as { exp: number };
    return this.complete.execute(sessionId, userId, lease, Buffer.from(JSON.stringify({
      schemaVersion: 1, provider: verified.provider, subject: verified.subject, ...response,
      refreshToken: response.refreshToken ?? previous.refreshToken,
      ...(verified.providerUsername === undefined ? {} : { providerUsername: verified.providerUsername }),
    })), new Date(claims.exp * 1000));
  }
}
