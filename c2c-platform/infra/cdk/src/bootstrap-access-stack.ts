import {
  ArnFormat,
  CfnOutput,
  CfnParameter,
  Duration,
  Fn,
  LegacyStackSynthesizer,
  Stack,
  type StackProps,
} from 'aws-cdk-lib';
import {
  ArnPrincipal,
  ManagedPolicy,
  Policy,
  PolicyDocument,
  PolicyStatement,
  Role,
  User,
} from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

const bootstrapQualifier = 'hnb659fds';
const authExecutionPolicyName = 'auction-c2c-auth-cloudformation-execution';

export class BootstrapAccessStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, {
      ...props,
      synthesizer: new LegacyStackSynthesizer(),
    });

    const operatorUserName = new CfnParameter(this, 'OperatorUserName', {
      type: 'String',
      allowedPattern: '^[A-Za-z0-9+=,.@_-]{1,64}$',
      description: 'Explicit existing same-account IAM username allowed to assume the temporary bootstrap role.',
    });
    const operatorUserArn = Fn.sub(
      'arn:${AWS::Partition}:iam::${AWS::AccountId}:user/${OperatorUserName}',
      { OperatorUserName: operatorUserName.valueAsString },
    );

    const bootstrapRoleArn = (roleName: string) => this.formatArn({
      service: 'iam',
      region: '',
      resource: 'role',
      resourceName: roleName,
      arnFormat: ArnFormat.SLASH_RESOURCE_NAME,
    });
    const cdkRoleArns = [
      bootstrapRoleArn(`cdk-${bootstrapQualifier}-deploy-role-${this.account}-${this.region}`),
      bootstrapRoleArn(`cdk-${bootstrapQualifier}-file-publishing-role-${this.account}-${this.region}`),
      bootstrapRoleArn(`cdk-${bootstrapQualifier}-image-publishing-role-${this.account}-${this.region}`),
      bootstrapRoleArn(`cdk-${bootstrapQualifier}-lookup-role-${this.account}-${this.region}`),
    ];

    const cdkRolesPattern = bootstrapRoleArn(`cdk-${bootstrapQualifier}-*`);
    const cdkExecutionRoleArn = bootstrapRoleArn(
      `cdk-${bootstrapQualifier}-cfn-exec-role-${this.account}-${this.region}`,
    );
    const cdkManagedPolicyArn = this.formatArn({
      service: 'iam',
      region: '',
      resource: 'policy',
      resourceName: authExecutionPolicyName,
      arnFormat: ArnFormat.SLASH_RESOURCE_NAME,
    });
    const awsReadOnlyPolicyArn = 'arn:aws:iam::aws:policy/ReadOnlyAccess';

    const bootstrapBoundary = new ManagedPolicy(this, 'BootstrapPermissionsBoundary', {
      managedPolicyName: 'auction-c2c-cdk-bootstrap-boundary',
      description: 'Limits the temporary CDK bootstrap role to the named CDK toolkit resources.',
      statements: [
        new PolicyStatement({
          sid: 'ManageOnlyTheCdkToolkitStack',
          actions: [
            'cloudformation:CreateChangeSet',
            'cloudformation:CreateStack',
            'cloudformation:DeleteChangeSet',
            'cloudformation:DeleteStack',
            'cloudformation:DescribeChangeSet',
            'cloudformation:DescribeStackEvents',
            'cloudformation:DescribeStacks',
            'cloudformation:ExecuteChangeSet',
            'cloudformation:GetTemplate',
            'cloudformation:ListStackResources',
            'cloudformation:UpdateStack',
            'cloudformation:UpdateTerminationProtection',
          ],
          resources: [`arn:${this.partition}:cloudformation:${this.region}:${this.account}:stack/CDKToolkit/*`],
        }),
        new PolicyStatement({
          sid: 'ReadCloudFormationStackInventory',
          actions: ['cloudformation:ListStacks', 'cloudformation:GetTemplateSummary'],
          resources: ['*'],
          conditions: { StringEquals: { 'aws:RequestedRegion': this.region } },
        }),
        new PolicyStatement({
          sid: 'ManageOnlyTheCdkAssetBucket',
          actions: ['s3:*'],
          resources: [
            `arn:${this.partition}:s3:::cdk-${bootstrapQualifier}-assets-${this.account}-${this.region}`,
            `arn:${this.partition}:s3:::cdk-${bootstrapQualifier}-assets-${this.account}-${this.region}/*`,
          ],
        }),
        new PolicyStatement({
          sid: 'ManageOnlyTheCdkImageRepository',
          actions: ['ecr:*'],
          resources: [
            `arn:${this.partition}:ecr:${this.region}:${this.account}:repository/cdk-${bootstrapQualifier}-container-assets-${this.account}-${this.region}`,
          ],
        }),
        new PolicyStatement({
          sid: 'GetEcrAuthorizationToken',
          actions: ['ecr:GetAuthorizationToken'],
          resources: ['*'],
        }),
        new PolicyStatement({
          sid: 'ManageOnlyTheCdkBootstrapVersionParameter',
          actions: ['ssm:*'],
          resources: [`arn:${this.partition}:ssm:${this.region}:${this.account}:parameter/cdk-bootstrap/${bootstrapQualifier}/version`],
        }),
        new PolicyStatement({
          sid: 'ManageOnlyCdkBootstrapRoles',
          actions: [
            'iam:CreateRole',
            'iam:DeleteRole',
            'iam:DeleteRolePolicy',
            'iam:DetachRolePolicy',
            'iam:GetRole',
            'iam:GetRolePolicy',
            'iam:ListAttachedRolePolicies',
            'iam:ListRolePolicies',
            'iam:PutRolePolicy',
            'iam:TagRole',
            'iam:UntagRole',
            'iam:UpdateAssumeRolePolicy',
          ],
          resources: [cdkRolesPattern],
        }),
        new PolicyStatement({
          sid: 'AttachOnlyReviewedCdkPolicies',
          actions: ['iam:AttachRolePolicy', 'iam:DetachRolePolicy'],
          resources: [cdkRolesPattern],
          conditions: {
            ArnEquals: {
              'iam:PolicyARN': [cdkManagedPolicyArn, awsReadOnlyPolicyArn],
            },
          },
        }),
        new PolicyStatement({
          sid: 'AttachCdkDeploymentReadOnlyPolicy',
          actions: ['iam:AttachRolePolicy', 'iam:DetachRolePolicy'],
          resources: [cdkRoleArns[0]],
          conditions: {
            ArnEquals: {
              'iam:PolicyARN': 'arn:aws:iam::aws:policy/AWSCloudFormationReadOnlyAccess',
            },
          },
        }),
        new PolicyStatement({
          sid: 'ReadOnlyReviewedManagedPolicies',
          actions: ['iam:GetPolicy', 'iam:GetPolicyVersion', 'iam:ListPolicyVersions'],
          resources: [cdkManagedPolicyArn, awsReadOnlyPolicyArn],
        }),
        new PolicyStatement({
          sid: 'PassOnlyTheCdkCloudFormationRole',
          actions: ['iam:PassRole'],
          resources: [cdkExecutionRoleArn],
          conditions: { StringEquals: { 'iam:PassedToService': 'cloudformation.amazonaws.com' } },
        }),
        new PolicyStatement({
          sid: 'AssumeOnlyCdkDeploymentAndLookupRoles',
          actions: ['sts:AssumeRole', 'sts:TagSession'],
          resources: cdkRoleArns,
        }),
      ],
    });

    const bootstrapOperator = new Role(this, 'BootstrapOperatorRole', {
      roleName: 'auction-c2c-cdk-bootstrap-operator',
      path: '/auction/',
      assumedBy: new ArnPrincipal(operatorUserArn),
      maxSessionDuration: Duration.hours(1),
      permissionsBoundary: bootstrapBoundary,
      inlinePolicies: {
        'cdk-bootstrap-operator-permissions': new PolicyDocument({
          statements: [
            new PolicyStatement({
              sid: 'DocumentedCdkBootstrapMinimum',
              actions: ['cloudformation:*', 'ecr:*', 'ssm:*', 's3:*', 'iam:*'],
              resources: ['*'],
            }),
            new PolicyStatement({
              sid: 'AssumeOnlyCdkDeploymentAndLookupRoles',
              actions: ['sts:AssumeRole', 'sts:TagSession'],
              resources: cdkRoleArns,
            }),
          ],
        }),
      },
    });

    new Policy(this, 'OperatorAssumeRolePolicy', {
      policyName: 'auction-c2c-bootstrap-role-assumption',
      users: [User.fromUserName(this, 'OperatorUser', operatorUserName.valueAsString)],
      statements: [
        new PolicyStatement({
          actions: ['sts:AssumeRole'],
          resources: [bootstrapOperator.roleArn],
        }),
      ],
    });

    const userPoolArn = `arn:${this.partition}:cognito-idp:${this.region}:${this.account}:userpool/*`;
    const kmsKeyArn = `arn:${this.partition}:kms:${this.region}:${this.account}:key/*`;
    const kmsAliasArn = `arn:${this.partition}:kms:${this.region}:${this.account}:alias/auction-c2c-sandbox-identity`;
    // CloudFormation's IAM role handler authorizes name-based IAM API calls against
    // the root-path role ARN, even when the role template declares /auction/.
    // IAM role names are unique account-wide, so both exact ARNs identify only this role.
    const identityVerificationRoleArns = [
      bootstrapRoleArn('auction-c2c-sandbox-identity-provider-verification'),
      bootstrapRoleArn('auction/auction-c2c-sandbox-identity-provider-verification'),
    ];
    const assetBucketArn = `arn:${this.partition}:s3:::cdk-${bootstrapQualifier}-assets-${this.account}-${this.region}`;
    const bootstrapVersionParameterArn = `arn:${this.partition}:ssm:${this.region}:${this.account}:parameter/cdk-bootstrap/${bootstrapQualifier}/version`;

    const authExecutionPolicy = new ManagedPolicy(this, 'AuthCloudFormationExecutionPolicy', {
      managedPolicyName: authExecutionPolicyName,
      description: 'CloudFormation permissions for the reviewed Auction C2C sandbox Cognito and KMS resources.',
      statements: [
        new PolicyStatement({
          sid: 'ReadCdkBootstrapVersion',
          actions: ['ssm:GetParameters'],
          resources: [bootstrapVersionParameterArn],
        }),
        new PolicyStatement({
          sid: 'ManageIdentityProviderVerificationRole',
          actions: [
            'iam:CreateRole',
            'iam:DeleteRole',
            'iam:DeleteRolePolicy',
            'iam:GetRole',
            'iam:GetRolePolicy',
            'iam:ListRolePolicies',
            'iam:PutRolePolicy',
            'iam:TagRole',
            'iam:UntagRole',
            'iam:UpdateAssumeRolePolicy',
            'iam:UpdateRole',
            'iam:UpdateRoleDescription',
          ],
          resources: identityVerificationRoleArns,
        }),
        new PolicyStatement({
          sid: 'CreateOnlyTaggedSandboxUserPool',
          actions: ['cognito-idp:CreateUserPool'],
          resources: ['*'],
          conditions: {
            StringEquals: {
              'aws:RequestedRegion': this.region,
              'aws:RequestTag/Project': 'auction-c2c',
              'aws:RequestTag/Environment': 'sandbox',
            },
          },
        }),
        new PolicyStatement({
          sid: 'ManageOnlyTaggedSandboxUserPoolResources',
          actions: [
            'cognito-idp:CreateManagedLoginBranding',
            'cognito-idp:CreateUserPoolClient',
            'cognito-idp:CreateUserPoolDomain',
            'cognito-idp:DeleteManagedLoginBranding',
            'cognito-idp:DeleteUserPool',
            'cognito-idp:DeleteUserPoolClient',
            'cognito-idp:DeleteUserPoolDomain',
            'cognito-idp:DescribeManagedLoginBranding',
            'cognito-idp:DescribeManagedLoginBrandingByClient',
            'cognito-idp:DescribeUserPool',
            'cognito-idp:DescribeUserPoolClient',
            'cognito-idp:DescribeUserPoolDomain',
            'cognito-idp:GetUserPoolMfaConfig',
            'cognito-idp:ListTagsForResource',
            'cognito-idp:SetUserPoolMfaConfig',
            'cognito-idp:TagResource',
            'cognito-idp:UntagResource',
            'cognito-idp:UpdateManagedLoginBranding',
            'cognito-idp:UpdateUserPool',
            'cognito-idp:UpdateUserPoolClient',
            'cognito-idp:UpdateUserPoolDomain',
          ],
          resources: [userPoolArn],
          conditions: {
            StringEquals: {
              'aws:RequestedRegion': this.region,
              'aws:ResourceTag/Project': 'auction-c2c',
              'aws:ResourceTag/Environment': 'sandbox',
            },
          },
        }),
        new PolicyStatement({
          sid: 'CreateOnlyTheApprovedSymmetricIdentityKey',
          actions: ['kms:CreateKey'],
          resources: ['*'],
          conditions: {
            StringEquals: {
              'aws:RequestedRegion': this.region,
              'aws:RequestTag/Project': 'auction-c2c',
              'aws:RequestTag/Environment': 'sandbox',
              'kms:KeySpec': 'SYMMETRIC_DEFAULT',
              'kms:KeyUsage': 'ENCRYPT_DECRYPT',
              'kms:KeyOrigin': 'AWS_KMS',
            },
            Bool: { 'kms:MultiRegion': 'false' },
          },
        }),
        new PolicyStatement({
          sid: 'TagOnlyTheApprovedIdentityKey',
          actions: ['kms:TagResource'],
          resources: [kmsKeyArn],
          conditions: {
            StringEquals: {
              'aws:RequestTag/Project': 'auction-c2c',
              'aws:RequestTag/Environment': 'sandbox',
              'kms:KeySpec': 'SYMMETRIC_DEFAULT',
              'kms:KeyUsage': 'ENCRYPT_DECRYPT',
              'kms:KeyOrigin': 'AWS_KMS',
            },
          },
        }),
        new PolicyStatement({
          sid: 'ManageOnlyTaggedIdentityKeys',
          actions: [
            'kms:DescribeKey',
            'kms:EnableKeyRotation',
            'kms:GetKeyRotationStatus',
            'kms:ListResourceTags',
            'kms:PutKeyPolicy',
            'kms:UntagResource',
            'kms:UpdateKeyDescription',
          ],
          resources: [kmsKeyArn],
          conditions: {
            StringEquals: {
              'aws:RequestedRegion': this.region,
              'aws:ResourceTag/Project': 'auction-c2c',
              'aws:ResourceTag/Environment': 'sandbox',
            },
          },
        }),
        new PolicyStatement({
          sid: 'CreateOrUpdateOnlyTheIdentityAlias',
          actions: ['kms:CreateAlias', 'kms:UpdateAlias'],
          resources: [kmsAliasArn],
        }),
        new PolicyStatement({
          sid: 'AssociateTheIdentityAliasOnlyWithTaggedKeys',
          actions: ['kms:CreateAlias', 'kms:UpdateAlias'],
          resources: [kmsKeyArn],
          conditions: {
            StringEquals: {
              'aws:ResourceTag/Project': 'auction-c2c',
              'aws:ResourceTag/Environment': 'sandbox',
            },
          },
        }),
        new PolicyStatement({
          sid: 'DeleteOnlyTheIdentityAlias',
          actions: ['kms:DeleteAlias'],
          resources: [kmsAliasArn],
        }),
        new PolicyStatement({
          sid: 'ListKmsAliasesInTargetRegion',
          actions: ['kms:ListAliases'],
          resources: ['*'],
          conditions: { StringEquals: { 'aws:RequestedRegion': this.region } },
        }),
        new PolicyStatement({
          sid: 'DecryptBootstrapAssetsThroughS3AwsManagedKey',
          actions: ['kms:Decrypt'],
          resources: [`arn:${this.partition}:kms:${this.region}:${this.account}:key/*`],
          conditions: {
            StringEquals: {
              'kms:ViaService': `s3.${this.region}.amazonaws.com`,
              'kms:CallerAccount': this.account,
            },
            'ForAnyValue:StringEquals': { 'kms:ResourceAliases': 'alias/aws/s3' },
          },
        }),
        new PolicyStatement({
          sid: 'ReadOnlyTheCdkAssetBucket',
          actions: ['s3:GetBucketLocation', 's3:ListBucket'],
          resources: [assetBucketArn],
        }),
        new PolicyStatement({
          sid: 'ReadOnlyCdkTemplatesAndAssets',
          actions: ['s3:GetObject', 's3:GetObjectVersion'],
          resources: [`${assetBucketArn}/*`],
        }),
      ],
    });

    new CfnOutput(this, 'BootstrapOperatorRoleArn', {
      description: 'Temporary role for the one-time CDK bootstrap and approved deployment.',
      value: bootstrapOperator.roleArn,
    });
    new CfnOutput(this, 'AuthCloudFormationExecutionPolicyArn', {
      description: 'Pass this managed policy ARN to cdk bootstrap; do not substitute AdministratorAccess.',
      value: authExecutionPolicy.managedPolicyArn,
    });
  }
}
