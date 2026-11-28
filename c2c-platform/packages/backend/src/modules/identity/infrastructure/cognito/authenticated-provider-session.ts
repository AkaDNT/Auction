import type { AuthenticatedProviderSession as AuthenticatedProviderSessionPort } from '../../application/ports/totp-enrollment-provider';
import type { VerifySessionMutation } from '../database/verify-session-mutation';
import type { ReadActiveSession } from '../database/read-active-session';
import type { ReadRefreshBundle } from '../database/read-refresh-bundle';
import type { ReadAuthenticatedSession } from './read-authenticated-session';

export class AuthenticatedProviderSession implements AuthenticatedProviderSessionPort {
  constructor(private readonly csrf: VerifySessionMutation, private readonly authenticated: ReadAuthenticatedSession,
    private readonly sessions: ReadActiveSession, private readonly bundles: ReadRefreshBundle) {}

  async authorize(credential: string, origin: unknown, csrfToken: unknown): Promise<{ accessToken: string }> {
    await this.csrf.execute(credential, origin, csrfToken);
    await this.authenticated.execute(credential);
    const session = await this.sessions.execute(credential);
    const bundle = await this.bundles.execute(session.sessionId, session.userId);
    return { accessToken: bundle.accessToken };
  }
}
