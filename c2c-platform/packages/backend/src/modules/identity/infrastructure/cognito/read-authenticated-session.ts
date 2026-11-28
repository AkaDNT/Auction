import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import type { ReadActiveSession } from '../database/read-active-session';
import type { ReadRefreshBundle } from '../database/read-refresh-bundle';
import type { RefreshUserSession } from '../../application/refresh-user-session';
import type { CognitoTokenVerifier } from './cognito-token-verifier';
import type { PostgresPermissionReader } from '../database/postgres-permission-reader';
import { InvalidSessionError } from '../../application/errors/session.errors';

export class ReadAuthenticatedSession {
  constructor(private readonly sessions: ReadActiveSession, private readonly refresh: RefreshUserSession,
    private readonly bundles: ReadRefreshBundle, private readonly verifier: CognitoTokenVerifier,
    private readonly uow: TypeOrmUnitOfWork, private readonly permissions: PostgresPermissionReader) {}
  async execute(credential: string) {
    const session = await this.sessions.execute(credential);
    await this.refresh.execute(session.sessionId, session.userId);
    const bundle = await this.bundles.execute(session.sessionId, session.userId);
    const verified = await this.verifier.verifyRefreshPair(bundle.idToken, bundle.accessToken, bundle.subject);
    if (verified.provider !== bundle.provider) throw new InvalidSessionError();
    return this.uow.execute(async manager => {
      const permissions = await this.permissions.readForAccount(manager, session.userId);
      await manager.query('SELECT id FROM identity.sessions WHERE id = $1 AND user_id = $2 FOR SHARE',
        [session.sessionId, session.userId]);
      // Recheck state with database time after acquiring account/session locks.
      const [row] = await manager.query(`SELECT u.email_verified, s.session_kind,
        s.absolute_expires_at, LEAST(s.absolute_expires_at, s.idle_expires_at) AS expires_at
        FROM identity.sessions s JOIN identity.users u ON u.id = s.user_id
        WHERE s.id = $1 AND s.user_id = $2 AND u.account_status = 'ACTIVE'
          AND s.revoked_at IS NULL AND s.absolute_expires_at > clock_timestamp()
          AND s.idle_expires_at > clock_timestamp()`, [session.sessionId, session.userId]) as
        Array<{ email_verified: boolean; session_kind: string; absolute_expires_at: Date; expires_at: Date }>;
      if (!row || !['USER', 'PRIVILEGED'].includes(row.session_kind)) throw new InvalidSessionError();
      return { userId: session.userId, emailVerified: row.email_verified, sessionKind: row.session_kind,
        permissions, expiresAt: row.expires_at.toISOString(), absoluteExpiresAt: row.absolute_expires_at.toISOString() };
    });
  }
}
