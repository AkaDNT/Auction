import { ArnFormat, CfnOutput, CfnParameter, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { Alarm, ComparisonOperator, Metric, TreatMissingData } from 'aws-cdk-lib/aws-cloudwatch';
import { SnsAction } from 'aws-cdk-lib/aws-cloudwatch-actions';
import { FilterPattern, LogGroup, MetricFilter } from 'aws-cdk-lib/aws-logs';
import { PolicyDocument, PolicyStatement, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { EmailSubscription } from 'aws-cdk-lib/aws-sns-subscriptions';
import { Topic, TopicPolicy } from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';

export class MediaReconciliationAlertsStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);

    const workerLogGroupName = new CfnParameter(this, 'WorkerLogGroupName', {
      type: 'String',
      description: 'Existing CloudWatch Logs group receiving the media worker structured JSON logs.',
      allowedPattern: '^/.+',
      constraintDescription: 'Use the exact existing CloudWatch log group name, beginning with /.',
    });
    const alertEmail = new CfnParameter(this, 'AlertEmail', {
      type: 'String',
      noEcho: true,
      description: 'Operator email. SNS sends a confirmation message; alerts are not delivered until confirmed.',
      allowedPattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$',
      constraintDescription: 'Enter one valid email address for the operator alert subscription.',
    });
    const receiptDlqQueueName = new CfnParameter(this, 'ReceiptDlqQueueName', {
      type: 'String',
      description: 'Exact dead-letter queue name exported by the listing media storage stack.',
      allowedPattern: '^[A-Za-z0-9_-]{1,80}$',
      constraintDescription: 'Use the SQS DLQ name from the listing media storage stack output.',
    });

    const topic = new Topic(this, 'AlertTopic', {
      displayName: 'Auction C2C listing media reconciliation alerts',
    });
    topic.addSubscription(new EmailSubscription(alertEmail.valueAsString));

    const logGroup = LogGroup.fromLogGroupName(this, 'WorkerLogGroup', workerLogGroupName.valueAsString);
    const filter = new MetricFilter(this, 'UnknownCompletionEvidenceMetric', {
      logGroup,
      metricNamespace: 'AuctionC2C/ListingMedia',
      metricName: 'UploadCompletionEvidenceUnknown',
      metricValue: '1',
      filterPattern: FilterPattern.all(
        FilterPattern.stringValue('$.event', '=', 'listing.upload_intent_expiry.evidence_pending'),
        FilterPattern.numberValue('$.unknownCount', '>', 0),
      ),
    });
    const alarmName = 'auction-c2c-listing-media-unknown-completion-evidence';
    const alarm = new Alarm(this, 'UnknownCompletionEvidenceAlarm', {
      alarmName,
      alarmDescription: 'One or more upload intents lack trusted S3 completion-time evidence and remain reserved for reconciliation.',
      metric: filter.metric({ statistic: 'Sum', period: Duration.minutes(5) }),
      threshold: 1,
      evaluationPeriods: 1,
      datapointsToAlarm: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
    alarm.addAlarmAction(new SnsAction(topic));
    alarm.addOkAction(new SnsAction(topic));
    const evidenceAlarmArn = this.formatArn({
      service: 'cloudwatch',
      resource: 'alarm',
      resourceName: alarmName,
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
    });
    const receiptDlqAlarmName = 'auction-c2c-listing-media-upload-receipt-dlq';
    const receiptDlqAlarm = new Alarm(this, 'UploadReceiptDlqAlarm', {
      alarmName: receiptDlqAlarmName,
      alarmDescription: 'At least one upload receipt is waiting in the dead-letter queue for investigation and redrive.',
      metric: new Metric({
        namespace: 'AWS/SQS',
        metricName: 'ApproximateNumberOfMessagesVisible',
        dimensionsMap: { QueueName: receiptDlqQueueName.valueAsString },
        statistic: 'Maximum',
        period: Duration.minutes(1),
      }),
      threshold: 1,
      evaluationPeriods: 1,
      datapointsToAlarm: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
    receiptDlqAlarm.addAlarmAction(new SnsAction(topic));
    receiptDlqAlarm.addOkAction(new SnsAction(topic));
    const receiptDlqAlarmArn = this.formatArn({
      service: 'cloudwatch',
      resource: 'alarm',
      resourceName: receiptDlqAlarmName,
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
    });
    const topicPolicy = new TopicPolicy(this, 'AlertTopicPolicy', {
      topics: [topic],
      policyDocument: new PolicyDocument({ statements: [new PolicyStatement({
        principals: [new ServicePrincipal('cloudwatch.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [topic.topicArn],
        conditions: {
          ArnEquals: { 'aws:SourceArn': [evidenceAlarmArn, receiptDlqAlarmArn] },
          StringEquals: { 'aws:SourceAccount': this.account },
        },
      })] }),
    });
    alarm.node.addDependency(topicPolicy);
    receiptDlqAlarm.node.addDependency(topicPolicy);

    topic.applyRemovalPolicy(RemovalPolicy.DESTROY);
    new CfnOutput(this, 'MediaReconciliationAlertTopicArn', {
      description: 'SNS topic for upload completion evidence reconciliation alerts.',
      value: topic.topicArn,
    });
    new CfnOutput(this, 'MediaReconciliationAlertName', {
      description: 'CloudWatch alarm for upload completion evidence awaiting operator reconciliation.',
      value: alarm.alarmName,
    });
    new CfnOutput(this, 'MediaReceiptDlqAlarmName', {
      description: 'CloudWatch alarm for media upload receipts in the dead-letter queue.',
      value: receiptDlqAlarm.alarmName,
    });
  }
}
