import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';

import { ListingMediaStorageStack } from './listing-media-storage-stack';

describe('listing media storage infrastructure', () => {
  function template(): Template {
    return Template.fromStack(new ListingMediaStorageStack(new App(), 'ListingMediaTest', {
      env: { account: '955075461109', region: 'ap-southeast-1' },
    }));
  }

  it('creates retained, private, versioned and encrypted quarantine and processed buckets', () => {
    const synthesized = template();
    synthesized.resourceCountIs('AWS::S3::Bucket', 2);
    synthesized.hasResourceProperties('AWS::S3::Bucket', Match.objectLike({
      VersioningConfiguration: { Status: 'Enabled' },
      BucketEncryption: { ServerSideEncryptionConfiguration: [{
        ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' },
      }] },
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
    }));

    const buckets = Object.values(synthesized.findResources('AWS::S3::Bucket')) as Array<{
      DeletionPolicy?: string;
      UpdateReplacePolicy?: string;
    }>;
    expect(buckets).toHaveLength(2);
    expect(buckets.every(bucket => bucket.DeletionPolicy === 'Retain' && bucket.UpdateReplacePolicy === 'Retain'))
      .toBe(true);
    const bucketNames = Object.values(synthesized.findResources('AWS::S3::Bucket'))
      .map((bucket: unknown) => (bucket as { Properties?: { BucketName?: string } }).Properties?.BucketName ?? '');
    expect(bucketNames.every(name => name.length <= 63)).toBe(true);
    expect(JSON.stringify(synthesized.toJSON())).not.toContain('LifecycleConfiguration');
  });

  it('restricts quarantine browser CORS to the supplied origin and upload headers', () => {
    const webOrigin = template().toJSON().Parameters.WebOrigin as { AllowedPattern: string };
    const originPattern = new RegExp(webOrigin.AllowedPattern);
    expect(originPattern.test('https://seller.example.com')).toBe(true);
    expect(originPattern.test('http://localhost:3000')).toBe(true);
    expect(originPattern.test('https://*.example.com')).toBe(false);
    expect(originPattern.test('https://seller.example.com?query')).toBe(false);
    expect(originPattern.test('https://user@seller.example.com')).toBe(false);
    template().hasParameter('WebOrigin', {
      Type: 'String',
    });
    template().hasResourceProperties('AWS::S3::Bucket', Match.objectLike({
      CorsConfiguration: { CorsRules: [Match.objectLike({
        AllowedOrigins: [{ Ref: Match.stringLikeRegexp('WebOrigin') }],
        AllowedMethods: ['PUT'],
        AllowedHeaders: ['content-type', 'if-none-match', 'x-amz-checksum-sha256'],
      })] },
    }));
  });

  it('routes only quarantine PUT notifications to an encrypted standard queue with bounded DLQ redrive', () => {
    const synthesized = template();
    synthesized.resourceCountIs('AWS::SQS::Queue', 2);
    synthesized.hasResourceProperties('AWS::SQS::Queue', Match.objectLike({
      QueueName: 'auction-c2c-sandbox-media-upload-receipts',
      VisibilityTimeout: 120,
      ReceiveMessageWaitTimeSeconds: 20,
      MessageRetentionPeriod: 1209600,
      SqsManagedSseEnabled: true,
      RedrivePolicy: Match.objectLike({
        maxReceiveCount: 5,
        deadLetterTargetArn: Match.anyValue(),
      }),
    }));
    const queues = Object.values(synthesized.findResources('AWS::SQS::Queue')) as Array<{
      DeletionPolicy?: string;
      UpdateReplacePolicy?: string;
    }>;
    expect(queues).toHaveLength(2);
    expect(queues.every(queue => queue.DeletionPolicy === 'Retain' && queue.UpdateReplacePolicy === 'Retain'))
      .toBe(true);
    synthesized.hasResourceProperties('AWS::SQS::Queue', Match.objectLike({
      QueueName: 'auction-c2c-sandbox-media-upload-receipts-dlq',
      MessageRetentionPeriod: 1209600,
      SqsManagedSseEnabled: true,
      RedriveAllowPolicy: Match.objectLike({ redrivePermission: 'byQueue' }),
    }));
    const notificationBuckets = Object.values(synthesized.findResources('AWS::S3::Bucket'))
      .filter((bucket: unknown) => Boolean((bucket as { Properties?: { NotificationConfiguration?: unknown } })
        .Properties?.NotificationConfiguration));
    expect(notificationBuckets).toHaveLength(1);
    synthesized.hasResourceProperties('AWS::S3::Bucket', Match.objectLike({
      NotificationConfiguration: { QueueConfigurations: [Match.objectLike({
        Event: 's3:ObjectCreated:Put',
        Filter: { S3Key: { Rules: [{ Name: 'prefix', Value: 'quarantine/' }] } },
      })] },
    }));
    synthesized.hasResourceProperties('AWS::SQS::QueuePolicy', Match.objectLike({
      PolicyDocument: Match.objectLike({ Statement: Match.arrayWith([
        Match.objectLike({
          Action: 'sqs:SendMessage',
          Principal: { Service: 's3.amazonaws.com' },
          Condition: Match.objectLike({
            ArnEquals: {
              'aws:SourceArn': 'arn:aws:s3:::auction-c2c-sandbox-955075461109-ap-southeast-1-quarantine',
            },
            StringEquals: { 'aws:SourceAccount': '955075461109' },
          }),
        }),
      ]) }),
    }));
    const queuePolicies = JSON.stringify(synthesized.findResources('AWS::SQS::QueuePolicy'));
    expect(queuePolicies).toContain('aws:SecureTransport');
    expect(queuePolicies).toContain('sqs:*');
  });

  it('creates separate ECS API and worker roles with scoped media and queue permissions', () => {
    const synthesized = template();
    synthesized.hasResourceProperties('AWS::IAM::Role', Match.objectLike({
      RoleName: 'auction-c2c-sandbox-media-api-task',
      AssumeRolePolicyDocument: Match.objectLike({ Statement: Match.arrayWith([Match.objectLike({
        Principal: { Service: 'ecs-tasks.amazonaws.com' },
        Condition: Match.objectLike({
          StringEquals: { 'aws:SourceAccount': '955075461109' },
          ArnLike: Match.anyValue(),
        }),
      })]) }),
    }));
    const iamPolicies = Object.values(synthesized.findResources('AWS::IAM::Policy')) as Array<{
      Properties?: { PolicyDocument?: unknown; Roles?: unknown };
    }>;
    const workerPolicy = iamPolicies.find(policy => JSON.stringify(policy.Properties?.Roles).includes('WorkerTaskRole'));
    expect(workerPolicy).toBeDefined();
    const workerPolicyJson = JSON.stringify(workerPolicy?.Properties?.PolicyDocument);
    expect(workerPolicyJson).toContain('sqs:ReceiveMessage');
    expect(workerPolicyJson).toContain('sqs:DeleteMessage');
    expect(workerPolicyJson).toContain('s3:ListBucketVersions');
    expect(workerPolicyJson).toContain('s3:DeleteObjectVersion');
    expect(workerPolicyJson).not.toContain('s3:*');
    expect(workerPolicyJson).not.toContain('s3:DeleteObject"');
    const apiPolicy = iamPolicies.find(policy => JSON.stringify(policy.Properties?.Roles).includes('ApiTaskRole'));
    expect(apiPolicy).toBeDefined();
    const apiPolicyJson = JSON.stringify(apiPolicy?.Properties?.PolicyDocument);
    expect(apiPolicyJson).toContain('s3:PutObject');
    expect(apiPolicyJson).toContain('s3:GetObjectVersion');
    expect(apiPolicyJson).not.toContain('s3:DeleteObject');
    expect(JSON.stringify(synthesized.toJSON())).not.toContain('AdministratorAccess');
  });

  it('does not introduce a Lambda notification custom resource or automatic object expiration', () => {
    const synthesized = template();
    synthesized.resourceCountIs('AWS::Lambda::Function', 0);
    synthesized.resourceCountIs('Custom::S3BucketNotifications', 0);
    expect(JSON.stringify(synthesized.toJSON())).not.toContain('LifecycleConfiguration');
  });

  it.each([
    ['auction-c2c-sandbox-media-api-task', 'ApiTaskPermissionsBoundaryArn'],
    ['auction-c2c-sandbox-media-worker-task', 'WorkerTaskPermissionsBoundaryArn'],
  ])('attaches a required permissions boundary to %s', (roleName, parameter) => {
    const synthesized = template();
    synthesized.hasResourceProperties('AWS::IAM::Role', {
      RoleName: roleName,
      PermissionsBoundary: { Ref: parameter },
    });
  });
});
