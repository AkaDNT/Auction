import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import type { TokenCipher } from '../../application/ports/token-cipher';
import type { SignOutDelivery } from './provider-sign-out-delivery';
import { parseProviderTokenBundle, type ProviderTokenBundle } from '../../application/provider-token-bundle';

export class ReadSignOutBundle {
  constructor(private readonly uow: TypeOrmUnitOfWork, private readonly cipher: TokenCipher) {}
  async execute(delivery: SignOutDelivery): Promise<ProviderTokenBundle> {
    const rows = await this.uow.execute(manager => manager.query(`SELECT t.encrypted_token_bundle, t.key_version
      FROM identity.provider_sign_out_operations o
      JOIN identity.sessions s ON s.id = o.request_session_id AND s.user_id = o.user_id
      JOIN identity.session_provider_tokens t ON t.session_id = s.id
      WHERE o.id = $1 AND o.user_id = $2 AND s.id = $3 AND o.scope = $4
        AND o.status = 'IN_PROGRESS' AND o.lease_token = $5 AND o.lease_until > clock_timestamp()
        AND s.revoked_at IS NOT NULL`,
    [delivery.operationId, delivery.userId, delivery.sessionId, delivery.scope, delivery.leaseToken])) as
      Array<{ encrypted_token_bundle: Buffer; key_version: number }>;
    if (!rows[0]) throw new Error('Sign-out delivery is not active.');
    const bytes = await this.cipher.decrypt({ ciphertext: rows[0].encrypted_token_bundle,
      keyVersion: rows[0].key_version }, { userId: delivery.userId, sessionId: delivery.sessionId });
    const bundle = parseProviderTokenBundle(bytes);
    const identities = await this.uow.execute(manager => manager.query(`SELECT id FROM identity.user_identities
      WHERE user_id = $1 AND provider = $2 AND provider_subject = $3`, [delivery.userId, bundle.provider, bundle.subject]));
    if (!identities.length) throw new Error('Sign-out provider ownership is invalid.');
    return bundle;
  }
}
