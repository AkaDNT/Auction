import type { VerifiedExternalIdentity } from './identity-token-verifier';

export type IdentityAccount = {
  userId: string;
  accountStatus: 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED';
  emailVerified: boolean;
  roles: string[];
};

export interface IdentityAccountRepository {
  resolve(externalIdentity: VerifiedExternalIdentity): Promise<IdentityAccount>;
}
