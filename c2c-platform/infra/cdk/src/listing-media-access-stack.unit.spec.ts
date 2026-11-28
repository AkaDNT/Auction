import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';

import { ListingMediaAccessStack } from './listing-media-access-stack';

describe('ListingMediaAccessStack', () => {
  it('creates a CloudFormation execution role trusted by CloudFormation', () => {
    const template = Template.fromStack(
      new ListingMediaAccessStack(new App(), 'ListingMediaAccessTest'),
    );

    template.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'sts:AssumeRole',
            Effect: 'Allow',
            Principal: {
              Service: Match.stringLikeRegexp('^cloudformation\\.amazonaws\\.com$'),
            },
          }),
        ]),
      },
    });
  });
});
