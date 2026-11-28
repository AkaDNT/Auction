import { App } from 'aws-cdk-lib';

import { ListingMediaStorageStack } from './listing-media-storage-stack';

export function createListingMediaStorageApp(environment: NodeJS.ProcessEnv = process.env): App {
  const account = environment.AUCTION_AWS_ACCOUNT?.trim();
  if (!account || !/^\d{12}$/.test(account)) {
    throw new Error('AUCTION_AWS_ACCOUNT must contain the explicit target account ID.');
  }

  const app = new App();
  new ListingMediaStorageStack(app, 'AuctionListingMediaStorage', {
    stackName: 'auction-c2c-sandbox-listing-media-storage',
    env: { account, region: 'ap-southeast-1' },
    terminationProtection: true,
  });
  return app;
}

if (require.main === module) createListingMediaStorageApp();
