import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';

import { MediaReconciliationAlertsStack } from './media-reconciliation-alerts-stack';

describe('media reconciliation alert infrastructure', () => {
  it('alerts only when trusted upload completion evidence is unknown', () => {
    const stack = new MediaReconciliationAlertsStack(new App(), 'MediaAlertsTest', {
      env: { account: '111111111111', region: 'ap-southeast-1' },
    });
    const template = Template.fromStack(stack);

    template.resourceCountIs('AWS::SNS::Topic', 1);
    template.hasParameter('ReceiptDlqQueueName', {
      Type: 'String',
      AllowedPattern: '^[A-Za-z0-9_-]{1,80}$',
    });
    template.hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: { Ref: Match.stringLikeRegexp('AlertEmail') },
      TopicArn: { Ref: Match.stringLikeRegexp('AlertTopic') },
    });
    template.hasResourceProperties('AWS::Logs::MetricFilter', {
      LogGroupName: { Ref: Match.stringLikeRegexp('WorkerLogGroupName') },
      FilterPattern: '{ ($.event = "listing.upload_intent_expiry.evidence_pending") && ($.unknownCount > 0) }',
      MetricTransformations: [{
        MetricNamespace: 'AuctionC2C/ListingMedia',
        MetricName: 'UploadCompletionEvidenceUnknown',
        MetricValue: '1',
      }],
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      Namespace: 'AuctionC2C/ListingMedia',
      MetricName: 'UploadCompletionEvidenceUnknown',
      Statistic: 'Sum',
      Period: 300,
      EvaluationPeriods: 1,
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
      AlarmActions: [{ Ref: Match.stringLikeRegexp('AlertTopic') }],
      OKActions: [{ Ref: Match.stringLikeRegexp('AlertTopic') }],
    });
    template.hasResourceProperties('AWS::SNS::TopicPolicy', {
      Topics: [{ Ref: Match.stringLikeRegexp('AlertTopic') }],
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([Match.objectLike({
          Action: 'sns:Publish',
          Effect: 'Allow',
          Principal: { Service: 'cloudwatch.amazonaws.com' },
          Condition: {
            ArnEquals: {
              'aws:SourceArn': Match.anyValue(),
            },
            StringEquals: { 'aws:SourceAccount': '111111111111' },
          },
        })]),
      }),
    });
    const policyIds = Object.keys(template.findResources('AWS::SNS::TopicPolicy'));
    expect(JSON.stringify(template.findResources('AWS::SNS::TopicPolicy')))
      .toContain('auction-c2c-listing-media-unknown-completion-evidence');
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'auction-c2c-listing-media-upload-receipt-dlq',
      Namespace: 'AWS/SQS',
      MetricName: 'ApproximateNumberOfMessagesVisible',
      Dimensions: [{ Name: 'QueueName', Value: { Ref: Match.stringLikeRegexp('ReceiptDlqQueueName') } }],
      Statistic: 'Maximum',
      Period: 60,
      EvaluationPeriods: 1,
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      TreatMissingData: 'notBreaching',
      AlarmActions: [{ Ref: Match.stringLikeRegexp('AlertTopic') }],
      OKActions: [{ Ref: Match.stringLikeRegexp('AlertTopic') }],
    });
    const alarms = Object.values(template.findResources('AWS::CloudWatch::Alarm')) as Array<{
      DependsOn?: string[];
    }>;
    expect(alarms).toHaveLength(2);
    expect(alarms.every(alarm => alarm.DependsOn?.some(dependency => policyIds.includes(dependency)))).toBe(true);
  });

  it('does not include an email address or log group name in the synthesized template', () => {
    const template = Template.fromStack(new MediaReconciliationAlertsStack(new App(), 'MediaAlertsTest', {
      env: { account: '111111111111', region: 'ap-southeast-1' },
    }));
    const serialized = JSON.stringify(template.toJSON());

    template.hasParameter('AlertEmail', { Type: 'String', NoEcho: true });
    template.hasParameter('WorkerLogGroupName', { Type: 'String', AllowedPattern: '^/.+' });
    template.hasParameter('ReceiptDlqQueueName', { Type: 'String' });
    expect(serialized).not.toContain('operator@example.com');
    expect(serialized).toContain('AlertEmail');
    expect(serialized).toContain('WorkerLogGroupName');
  });
});
