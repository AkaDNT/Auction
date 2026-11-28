import { App } from 'aws-cdk-lib';
import { BootstrapAccessStack } from './bootstrap-access-stack';

const account = process.env.AUCTION_AWS_ACCOUNT;
if (!account || !/^\d{12}$/.test(account)) {
  throw new Error('AUCTION_AWS_ACCOUNT must contain the explicit target account ID.');
}

const app = new App();
new BootstrapAccessStack(app, 'AuctionBootstrapAccess', {
  stackName: 'auction-c2c-bootstrap-access',
  env: { account, region: 'ap-southeast-1' },
  terminationProtection: true,
});
