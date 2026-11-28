import { Template } from 'aws-cdk-lib/assertions';

import { createListingMediaStorageApp } from './listing-media-storage-app';

describe('listing media storage CDK app composition', () => {
  it('requires an explicit target account and synthesizes the protected storage stack', () => {
    expect(() => createListingMediaStorageApp({} as NodeJS.ProcessEnv))
      .toThrow('AUCTION_AWS_ACCOUNT must contain the explicit target account ID.');
    expect(() => createListingMediaStorageApp({ AUCTION_AWS_ACCOUNT: 'not-an-account' } as NodeJS.ProcessEnv))
      .toThrow('AUCTION_AWS_ACCOUNT must contain the explicit target account ID.');

    const assembly = createListingMediaStorageApp({ AUCTION_AWS_ACCOUNT: '955075461109' } as NodeJS.ProcessEnv).synth();
    const artifact = assembly.getStackArtifact('AuctionListingMediaStorage');
    expect(artifact.stackName).toBe('auction-c2c-sandbox-listing-media-storage');
    expect(artifact.environment).toMatchObject({
      account: '955075461109',
      region: 'ap-southeast-1',
      name: 'aws://955075461109/ap-southeast-1',
    });
    const manifest = JSON.parse(JSON.stringify(artifact.manifest)) as {
      properties?: { terminationProtection?: boolean };
    };
    expect(manifest.properties?.terminationProtection).toBe(true);
    Template.fromJSON(artifact.template).resourceCountIs('AWS::S3::Bucket', 2);
  });
});
