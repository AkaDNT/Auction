import type { ListingUnitOfWork } from '../../modules/listing/application/listing-unit-of-work';
import { PostgresListingUnitOfWork } from '../../modules/listing/infrastructure/database/postgres-listing-unit-of-work';
import { ReadAccountEligibility } from '../../modules/identity/infrastructure/database/read-account-eligibility';
import { CheckSellerEligibility } from '../../modules/seller/infrastructure/database/check-seller-eligibility';
import type { TypeOrmUnitOfWork } from './unit-of-work';

export function createListingUnitOfWork(unitOfWork: TypeOrmUnitOfWork): ListingUnitOfWork {
  const accountEligibility = new ReadAccountEligibility();
  const sellerEligibility = new CheckSellerEligibility(accountEligibility);
  return new PostgresListingUnitOfWork(unitOfWork,
    (manager, userId) => sellerEligibility.execute(manager, userId),
    (manager, userId) => accountEligibility.lockActiveAccounts(manager, [userId]));
}
