import type {
  IdentityAccount,
  IdentityAccountRepository,
} from '../ports/identity-account-repository';
import type { VerifiedExternalIdentity } from '../ports/identity-token-verifier';
import { IdentityAccountNotActiveError } from '../errors/identity-account.errors';

export class ResolveIdentityAccount {
  constructor(private readonly accounts: IdentityAccountRepository) {}

  async execute(externalIdentity: VerifiedExternalIdentity): Promise<IdentityAccount> {
    const account = await this.accounts.resolve(externalIdentity);
    if (account.accountStatus !== 'ACTIVE') {
      throw new IdentityAccountNotActiveError();
    }
    return account;
  }
}
