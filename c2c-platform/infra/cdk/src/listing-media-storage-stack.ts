import { ArnFormat, CfnOutput, CfnParameter, Duration, RemovalPolicy, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import { Effect, ManagedPolicy, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { BlockPublicAccess, Bucket, BucketEncryption, HttpMethods, ObjectOwnership, type CfnBucket } from 'aws-cdk-lib/aws-s3';
import { CfnQueuePolicy, Queue, QueueEncryption, type CfnQueue } from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

const PROJECT = 'auction-c2c';
const ENVIRONMENT = 'sandbox';
const RECEIPT_QUEUE_NAME = 'auction-c2c-sandbox-media-upload-receipts';
const RECEIPT_DLQ_NAME = 'auction-c2c-sandbox-media-upload-receipts-dlq';

/**
 * Private, versioned S3 media storage and durable S3 receipt queue.
 * This stack creates resources only when explicitly deployed by its owner.
 */
export class ListingMediaStorageStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);

    const account = props.env?.account;
    const region = props.env?.region;
    if (!account || !/^\d{12}$/.test(account) || !region || region !== 'ap-southeast-1') {
      throw new Error('Listing media storage requires an explicit account and ap-southeast-1 region.');
    }

    const webOrigin = new CfnParameter(this, 'WebOrigin', {
      type: 'String',
      description: 'Exact browser origin allowed to PUT quarantine uploads; use HTTPS except localhost development.',
      allowedPattern: '^(?:https://[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*|http://localhost)(?::[0-9]{1,5})?$',
      constraintDescription: 'Use an HTTPS origin with a concrete hostname or http://localhost, with an optional port.',
    });
    const apiBoundaryArn = new CfnParameter(this, 'ApiTaskPermissionsBoundaryArn', {
      type: 'String',
      description: 'ARN of the permissions boundary for the Media API task role.',
    });
    const workerBoundaryArn = new CfnParameter(this, 'WorkerTaskPermissionsBoundaryArn', {
      type: 'String',
      description: 'ARN of the permissions boundary for the Media worker task role.',
    });

    const quarantineBucketName = `${PROJECT}-${ENVIRONMENT}-${account}-${region}-quarantine`;
    const processedBucketName = `${PROJECT}-${ENVIRONMENT}-${account}-${region}-processed`;
    const quarantineBucket = new Bucket(this, 'QuarantineBucket', {
      bucketName: quarantineBucketName,
      versioned: true,
      encryption: BucketEncryption.S3_MANAGED,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
      cors: [{
        allowedOrigins: [webOrigin.valueAsString],
        allowedMethods: [HttpMethods.PUT],
        allowedHeaders: ['content-type', 'if-none-match', 'x-amz-checksum-sha256'],
      }],
    });
    const processedBucket = new Bucket(this, 'ProcessedBucket', {
      bucketName: processedBucketName,
      versioned: true,
      encryption: BucketEncryption.S3_MANAGED,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const deadLetterQueue = new Queue(this, 'ReceiptDeadLetterQueue', {
      queueName: RECEIPT_DLQ_NAME,
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const receiptQueue = new Queue(this, 'ReceiptQueue', {
      queueName: RECEIPT_QUEUE_NAME,
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      visibilityTimeout: Duration.seconds(120),
      receiveMessageWaitTime: Duration.seconds(20),
      retentionPeriod: Duration.days(14),
      deadLetterQueue: { queue: deadLetterQueue, maxReceiveCount: 5 },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const deadLetterQueueResource = deadLetterQueue.node.defaultChild as CfnQueue;
    deadLetterQueueResource.addPropertyOverride('RedriveAllowPolicy', {
      redrivePermission: 'byQueue',
      sourceQueueArns: [this.formatArn({
        service: 'sqs',
        resource: RECEIPT_QUEUE_NAME,
        arnFormat: ArnFormat.NO_RESOURCE_NAME,
      })],
    });

    const allowQuarantineReceipts = receiptQueue.addToResourcePolicy(new PolicyStatement({
      sid: 'AllowQuarantineBucketReceipts',
      effect: Effect.ALLOW,
      principals: [new ServicePrincipal('s3.amazonaws.com')],
      actions: ['sqs:SendMessage'],
      resources: [receiptQueue.queueArn],
      conditions: {
        ArnEquals: { 'aws:SourceArn': `arn:aws:s3:::${quarantineBucketName}` },
        StringEquals: { 'aws:SourceAccount': account },
      },
    }));
    if (!allowQuarantineReceipts.statementAdded) {
      throw new Error('The S3 receipt queue policy could not be added.');
    }
    const receiptQueuePolicy = receiptQueue.node.findChild('Policy').node.defaultChild as CfnQueuePolicy;

    const quarantineResource = quarantineBucket.node.defaultChild as CfnBucket;
    quarantineResource.addPropertyOverride('NotificationConfiguration.QueueConfigurations', [{
      Event: 's3:ObjectCreated:Put',
      Queue: receiptQueue.queueArn,
      Filter: { S3Key: { Rules: [{ Name: 'prefix', Value: 'quarantine/' }] } },
    }]);
    quarantineResource.addResourceDependency(receiptQueuePolicy);

    const apiTaskRole = this.createTaskRole(
      'ApiTaskRole', 'auction-c2c-sandbox-media-api-task', account, region, apiBoundaryArn.valueAsString,
    );
    const workerTaskRole = this.createTaskRole(
      'WorkerTaskRole', 'auction-c2c-sandbox-media-worker-task', account, region, workerBoundaryArn.valueAsString,
    );

    apiTaskRole.addToPolicy(new PolicyStatement({
      sid: 'SignQuarantineUploads',
      actions: ['s3:PutObject'],
      resources: [`${quarantineBucket.bucketArn}/quarantine/*`],
    }));
    apiTaskRole.addToPolicy(new PolicyStatement({
      sid: 'SignPrivateProcessedMediaReads',
      actions: ['s3:GetObjectVersion'],
      resources: [`${processedBucket.bucketArn}/processed/*`],
    }));

    workerTaskRole.addToPolicy(new PolicyStatement({
      sid: 'ConsumeUploadReceipts',
      actions: ['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:GetQueueAttributes'],
      resources: [receiptQueue.queueArn],
    }));
    workerTaskRole.addToPolicy(new PolicyStatement({
      sid: 'ReadAndVerifyQuarantinedUploads',
      actions: ['s3:GetObject', 's3:GetObjectVersion'],
      resources: [`${quarantineBucket.bucketArn}/quarantine/*`],
    }));
    workerTaskRole.addToPolicy(new PolicyStatement({
      sid: 'ListQuarantinedUploadVersions',
      actions: ['s3:ListBucketVersions'],
      resources: [quarantineBucket.bucketArn],
      conditions: { StringLike: { 's3:prefix': ['quarantine/*'] } },
    }));
    workerTaskRole.addToPolicy(new PolicyStatement({
      sid: 'WriteAndVerifyProcessedVariants',
      actions: ['s3:PutObject', 's3:GetObject'],
      resources: [`${processedBucket.bucketArn}/processed/*`],
    }));
    workerTaskRole.addToPolicy(new PolicyStatement({
      sid: 'DeleteExactUnreferencedMediaVersions',
      actions: ['s3:DeleteObjectVersion'],
      resources: [
        `${quarantineBucket.bucketArn}/quarantine/*`,
        `${processedBucket.bucketArn}/processed/*`,
      ],
    }));

    for (const resource of [quarantineBucket, processedBucket, deadLetterQueue, receiptQueue]) {
      Tags.of(resource).add('Project', PROJECT);
      Tags.of(resource).add('Environment', ENVIRONMENT);
      Tags.of(resource).add('ManagedBy', 'AWS-CDK');
    }
    for (const role of [apiTaskRole, workerTaskRole]) {
      Tags.of(role).add('Project', PROJECT);
      Tags.of(role).add('Environment', ENVIRONMENT);
      Tags.of(role).add('ManagedBy', 'AWS-CDK');
    }

    this.output('QuarantineBucketName', quarantineBucket.bucketName, 'Private versioned upload quarantine bucket.');
    this.output('ProcessedBucketName', processedBucket.bucketName, 'Private versioned processed media bucket.');
    this.output('ReceiptQueueUrl', receiptQueue.queueUrl, 'S3 upload receipt queue URL for the worker configuration.');
    this.output('ReceiptQueueArn', receiptQueue.queueArn, 'S3 upload receipt queue ARN.');
    this.output('ReceiptDlqQueueName', deadLetterQueue.queueName, 'DLQ name; pass to the media alert stack.');
    this.output('ApiTaskRoleArn', apiTaskRole.roleArn, 'Least-privilege ECS task role for media API access.');
    this.output('WorkerTaskRoleArn', workerTaskRole.roleArn, 'Least-privilege ECS task role for media worker access.');
  }

  private createTaskRole(id: string, roleName: string, account: string, region: string, boundaryArn: string): Role {
    return new Role(this, id, {
      roleName,
      assumedBy: new ServicePrincipal('ecs-tasks.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': account },
          ArnLike: { 'aws:SourceArn': `arn:aws:ecs:${region}:${account}:*` },
        },
      }),
      description: `Least-privilege ECS task role for ${roleName}.`,
      permissionsBoundary: ManagedPolicy.fromManagedPolicyArn(this, `${id}PermissionsBoundary`, boundaryArn),
    });
  }

  private output(id: string, value: string, description: string): void {
    new CfnOutput(this, id, { value, description });
  }
}
