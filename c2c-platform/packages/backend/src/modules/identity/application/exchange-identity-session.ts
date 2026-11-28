import type { IdentityTokenVerifier } from './ports/identity-token-verifier';
import type { ResolveIdentityAccount } from './use-cases/resolve-identity-account';
import type { UserSessionCreator } from './ports/user-session-creator';

export class ExchangeIdentitySession {
  constructor(private readonly verifier: IdentityTokenVerifier, private readonly accounts: ResolveIdentityAccount,
    private readonly sessions: UserSessionCreator) {}
  async execute(idToken: string, accessToken: string, refreshToken: string,
    nonce: string, refreshExpiresAt: Date, attemptId: string, csrfToken?: string): Promise<string> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(attemptId ?? '')) {
      throw new Error('Trusted login attempt is required.');
    }
    if (!refreshToken.trim()) throw new Error('Refresh token is required.');
    const identity = await this.verifier.verifyPair(idToken, accessToken, nonce);
    const account = await this.accounts.execute(identity);
    // Read expiry only from the exact access token which passed signature and claim validation.
    const claims = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString('utf8')) as { exp: number };
    return this.sessions.execute(account.userId, Buffer.from(JSON.stringify({
      schemaVersion: 1, provider: identity.provider, subject: identity.subject,
      ...(identity.providerUsername === undefined ? {} : { providerUsername: identity.providerUsername }),
      accessToken, idToken, refreshToken,
    })), refreshExpiresAt, new Date(claims.exp * 1000), attemptId, csrfToken);
  }
}
