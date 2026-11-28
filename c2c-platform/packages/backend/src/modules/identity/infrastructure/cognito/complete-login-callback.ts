import type { ResolveLoginAttempt } from '../database/resolve-login-attempt';
import type { CognitoRefreshClient } from './cognito-refresh-client';
import type { ExchangeIdentitySession } from '../../application/exchange-identity-session';
import { randomBytes } from 'node:crypto';
import type { ReadActiveSession } from '../database/read-active-session';

export class CompleteLoginCallback {
  constructor(private readonly attempts: ResolveLoginAttempt, private readonly provider: CognitoRefreshClient,
    private readonly exchange: ExchangeIdentitySession, private readonly redirectUri: string,
    private readonly sessions: ReadActiveSession) {}
  async execute(state: string, binding: string, code: string): Promise<{
    credential: string; csrfToken: string; absoluteExpiresAt: string;
  }> {
    if (!code || code.length > 8192) throw new Error('Authorization code is invalid.');
    const attempt = await this.attempts.execute(state, binding);
    const response = await this.provider.exchangeCode(code, attempt.verifier, this.redirectUri);
    const csrfToken = randomBytes(32).toString('base64url');
    const credential = await this.exchange.execute(response.idToken, response.accessToken, response.refreshToken,
      attempt.nonce, new Date(Date.now() + 7 * 86400000), attempt.attemptId, csrfToken);
    const session = await this.sessions.execute(credential);
    return { credential, csrfToken, absoluteExpiresAt: session.absoluteExpiresAt.toISOString() };
  }
}
