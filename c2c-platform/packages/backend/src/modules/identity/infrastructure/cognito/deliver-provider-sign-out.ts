import type { ProviderSignOutDelivery } from '../database/provider-sign-out-delivery';
import type { ReadSignOutBundle } from '../database/read-sign-out-bundle';
import type { CognitoSignOutClient } from './cognito-sign-out-client';

export class DeliverProviderSignOut {
  constructor(private readonly ledger: ProviderSignOutDelivery, private readonly bundles: ReadSignOutBundle,
    private readonly client: CognitoSignOutClient, private readonly issuer: string,
    private readonly prepareCredentials: () => Promise<void> = async () => {}) {}
  async execute(operationId: string): Promise<boolean> {
    // Interactive authentication must finish before starting the bounded durable lease.
    await this.prepareCredentials();
    const delivery = await this.ledger.claim(operationId);
    if (!delivery) return false;
    let outcome: 'SUCCEEDED' | 'UNKNOWN' = 'UNKNOWN';
    try {
      const bundle = await this.bundles.execute(delivery);
      if (bundle.provider !== this.issuer) throw new Error('Sign-out provider does not match configuration.');
      if (delivery.scope === 'ALL') {
        if (!bundle.providerUsername) throw new Error('Verified sign-out target is unavailable.');
        outcome = await this.client.globalSignOut(bundle.providerUsername);
      } else {
        outcome = await this.client.revokeRefreshToken(bundle.refreshToken);
      }
    } catch {
      // Decryption/configuration/provider failures leave revocation intact. No
      // token or raw provider error is returned to a browser or business log.
      outcome = 'UNKNOWN';
    }
    const finished = await this.ledger.finish(operationId, delivery.leaseToken, outcome);
    return finished && outcome === 'SUCCEEDED';
  }
}
