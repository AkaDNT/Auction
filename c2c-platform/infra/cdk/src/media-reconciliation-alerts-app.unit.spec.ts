import { createMediaReconciliationAlertsApp } from './media-reconciliation-alerts-app';

describe('media reconciliation alerts app', () => {
  it('requires an explicit 12-digit AWS account', () => {
    expect(() => createMediaReconciliationAlertsApp({})).toThrow(
      'AUCTION_AWS_ACCOUNT must contain the explicit target account ID.',
    );
    expect(() => createMediaReconciliationAlertsApp({ AUCTION_AWS_ACCOUNT: '123' })).toThrow(
      'AUCTION_AWS_ACCOUNT must contain the explicit target account ID.',
    );
  });

  it('uses the sandbox-specific alert stack name', () => {
    const app = createMediaReconciliationAlertsApp({ AUCTION_AWS_ACCOUNT: '955075461109' });
    const assembly = app.synth();
    const stack = assembly.getStackArtifact('AuctionMediaReconciliationAlerts');

    expect(stack.stackName).toBe('auction-c2c-sandbox-media-reconciliation-alerts');
  });

  it('enables termination protection for the alert stack', () => {
    const app = createMediaReconciliationAlertsApp({ AUCTION_AWS_ACCOUNT: '955075461109' });
    const assembly = app.synth();
    const stack = assembly.getStackArtifact('AuctionMediaReconciliationAlerts');
    const manifest = JSON.parse(JSON.stringify(stack.manifest)) as {
      properties?: { terminationProtection?: boolean };
    };
    expect(manifest.properties?.terminationProtection).toBe(true);
  });
});
