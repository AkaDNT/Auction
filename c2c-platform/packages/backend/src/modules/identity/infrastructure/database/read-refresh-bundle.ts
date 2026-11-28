import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import type { TokenCipher } from '../../application/ports/token-cipher';
import { parseProviderTokenBundle, type ProviderTokenBundle } from '../../application/provider-token-bundle';
import { InvalidSessionError } from '../../application/errors/session.errors';

export class ReadRefreshBundle {
  constructor(private readonly uow: TypeOrmUnitOfWork, private readonly cipher: TokenCipher) {}
  async execute(sessionId: string, userId: string): Promise<ProviderTokenBundle> {
    const rows = await this.uow.execute(async (manager) => manager.query(`
      SELECT t.encrypted_token_bundle, t.key_version FROM identity.session_provider_tokens t
      JOIN identity.sessions s ON s.id = t.session_id
      JOIN identity.users u ON u.id = s.user_id
      WHERE s.id = $1 AND s.user_id = $2 AND u.account_status = 'ACTIVE'
        AND s.revoked_at IS NULL AND s.absolute_expires_at > clock_timestamp()
        AND s.idle_expires_at > clock_timestamp()`, [sessionId, userId])) as
      Array<{ encrypted_token_bundle: Buffer; key_version: number }>;
    if (!rows[0]) throw new InvalidSessionError();
    const plaintext = await this.cipher.decrypt({ ciphertext: rows[0].encrypted_token_bundle,
      keyVersion: rows[0].key_version }, { sessionId, userId });
    const bundle = parseProviderTokenBundle(plaintext);
    const identities = await this.uow.execute((manager) => manager.query(`
      SELECT id FROM identity.user_identities WHERE user_id = $1 AND provider = $2
        AND provider_subject = $3`, [userId, bundle.provider, bundle.subject]));
    if (!identities.length) throw new InvalidSessionError();
    return bundle;
  }
}
