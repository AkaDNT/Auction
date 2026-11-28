import { App } from 'aws-cdk-lib';

import { MediaReconciliationAlertsStack } from './media-reconciliation-alerts-stack';

export function createMediaReconciliationAlertsApp(environment: NodeJS.ProcessEnv = process.env): App {
  const account = environment.AUCTION_AWS_ACCOUNT?.trim();
  if (!account || !/^\d{12}$/.test(account)) {
    throw new Error('AUCTION_AWS_ACCOUNT must contain the explicit target account ID.');
  }

  const app = new App();
  new MediaReconciliationAlertsStack(app, 'AuctionMediaReconciliationAlerts', {
    stackName: 'auction-c2c-sandbox-media-reconciliation-alerts',
    env: { account, region: 'ap-southeast-1' },
    terminationProtection: true,
  });
  return app;
}

if (require.main === module) createMediaReconciliationAlertsApp();
