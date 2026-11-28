import { App } from 'aws-cdk-lib';
import { BootstrapAccessStack } from './bootstrap-access-stack';

type SynthTemplate = {
  Parameters: Record<string, { Type: string }>;
  Outputs: Record<string, { Value: unknown }>;
  Resources: Record<string, {
    Properties: Record<string, unknown>;
    Type: string;
  }>;
};

describe('CDK bootstrap access infrastructure', () => {
  function synth(): SynthTemplate {
    const app = new App();
    const stack = new BootstrapAccessStack(app, 'BootstrapAccessTest', {
      env: { account: '111111111111', region: 'ap-southeast-1' },
    });
    return app.synth().getStackArtifact(stack.artifactId).template as SynthTemplate;
  }

  function resourcesOfType(template: SynthTemplate, type: string) {
    return Object.values(template.Resources).filter((resource) => resource.Type === type);
  }

  it('creates a one-hour bootstrap role trusted only by the configured IAM user', () => {
    const template = synth();
    const role = resourcesOfType(template, 'AWS::IAM::Role')
      .find((resource) => resource.Properties.RoleName === 'auction-c2c-cdk-bootstrap-operator');

    expect(role).toBeDefined();
    expect(role?.Properties).toMatchObject({
      Path: '/auction/',
      MaxSessionDuration: 3600,
      AssumeRolePolicyDocument: {
        Statement: [{
          Effect: 'Allow',
          Action: 'sts:AssumeRole',
          Principal: {
            AWS: {
              'Fn::Sub': [
                'arn:${AWS::Partition}:iam::${AWS::AccountId}:user/${OperatorUserName}',
                { OperatorUserName: { Ref: 'OperatorUserName' } },
              ],
            },
          },
        }],
      },
    });
    expect(role?.Properties.PermissionsBoundary).toBeDefined();
  });

  it('limits bootstrap role assumptions to CDK roles in the selected account and Region', () => {
    const template = synth();
    const role = resourcesOfType(template, 'AWS::IAM::Role')
      .find((resource) => resource.Properties.RoleName === 'auction-c2c-cdk-bootstrap-operator');
    const policies = role?.Properties.Policies as Array<{
      PolicyDocument: { Statement: Array<Record<string, unknown>> };
    }>;
    const statements = policies?.flatMap((policy) => policy.PolicyDocument.Statement) ?? [];
    const bootstrapPermissions = statements.find((statement) => statement.Sid === 'DocumentedCdkBootstrapMinimum');
    const roleAssumption = statements.find((statement) => statement.Sid === 'AssumeOnlyCdkDeploymentAndLookupRoles');

    expect(bootstrapPermissions).toMatchObject({
      Effect: 'Allow',
      Action: ['cloudformation:*', 'ecr:*', 'ssm:*', 's3:*', 'iam:*'],
      Resource: '*',
    });
    expect(JSON.stringify(roleAssumption)).toContain('cdk-hnb659fds-deploy-role-111111111111-ap-southeast-1');
    expect(JSON.stringify(roleAssumption)).toContain('cdk-hnb659fds-file-publishing-role-111111111111-ap-southeast-1');
    expect(JSON.stringify(roleAssumption)).toContain('cdk-hnb659fds-image-publishing-role-111111111111-ap-southeast-1');
    expect(JSON.stringify(roleAssumption)).toContain('cdk-hnb659fds-lookup-role-111111111111-ap-southeast-1');
  });

  it('grants the configured IAM user only sts:AssumeRole on the bootstrap role', () => {
    const policy = resourcesOfType(synth(), 'AWS::IAM::Policy')
      .find((resource) => resource.Properties.PolicyName === 'auction-c2c-bootstrap-role-assumption');

    expect(policy?.Properties).toMatchObject({
      Users: [{ Ref: 'OperatorUserName' }],
      PolicyDocument: {
        Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole' }],
      },
    });
    expect(JSON.stringify(policy?.Properties.PolicyDocument)).toContain('BootstrapOperatorRole');
  });

  it('creates a scoped Auth CloudFormation policy without AdministratorAccess', () => {
    const policy = resourcesOfType(synth(), 'AWS::IAM::ManagedPolicy')
      .find((resource) => resource.Properties.ManagedPolicyName === 'auction-c2c-auth-cloudformation-execution');
    const policyDocument = policy?.Properties.PolicyDocument as {
      Statement: Array<Record<string, unknown>>;
    } | undefined;
    const statements = policyDocument?.Statement ?? [];
    const cognitoActions = JSON.stringify(statements.filter((statement) =>
      JSON.stringify(statement.Action).includes('cognito-idp:')));
    const kmsActions = JSON.stringify(statements.filter((statement) =>
      JSON.stringify(statement.Action).includes('kms:')));

    expect(policy).toBeDefined();
    expect(cognitoActions).toContain('cognito-idp:CreateUserPool');
    expect(cognitoActions).toContain('cognito-idp:CreateUserPoolClient');
    expect(cognitoActions).toContain('cognito-idp:CreateUserPoolDomain');
    expect(cognitoActions).toContain('cognito-idp:CreateManagedLoginBranding');
    const bootstrapVersionRead = statements.find((statement) => statement.Sid === 'ReadCdkBootstrapVersion');
    expect(bootstrapVersionRead).toMatchObject({
      Effect: 'Allow',
      Action: 'ssm:GetParameters',
      Resource: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':ssm:ap-southeast-1:111111111111:parameter/cdk-bootstrap/hnb659fds/version']] },
    });
    expect(kmsActions).toContain('kms:CreateKey');
    expect(kmsActions).toContain('kms:PutKeyPolicy');
    expect(kmsActions).toContain('kms:EnableKeyRotation');
    expect(kmsActions).toContain('kms:CreateAlias');
    expect(kmsActions).toContain('kms:ListAliases');
    expect(kmsActions).toContain('kms:Decrypt');
    const assetDecrypt = statements.find((statement) =>
      statement.Sid === 'DecryptBootstrapAssetsThroughS3AwsManagedKey');
    expect(assetDecrypt).toMatchObject({
      Effect: 'Allow',
      Action: 'kms:Decrypt',
      Condition: {
        StringEquals: {
          'kms:ViaService': 's3.ap-southeast-1.amazonaws.com',
          'kms:CallerAccount': '111111111111',
        },
        'ForAnyValue:StringEquals': { 'kms:ResourceAliases': 'alias/aws/s3' },
      },
    });
    expect(JSON.stringify(assetDecrypt?.Resource)).toContain(':kms:ap-southeast-1:111111111111:key/*');
    expect(JSON.stringify(policyDocument)).not.toContain('AdministratorAccess');
  });

  it('limits CloudFormation role management to the identity verification role', () => {
    const policy = resourcesOfType(synth(), 'AWS::IAM::ManagedPolicy')
      .find((resource) => resource.Properties.ManagedPolicyName === 'auction-c2c-auth-cloudformation-execution');
    const document = policy?.Properties.PolicyDocument as { Statement: Array<Record<string, unknown>> };
    const statement = document.Statement.find((entry) => entry.Sid === 'ManageIdentityProviderVerificationRole');

    expect(statement).toMatchObject({
      Effect: 'Allow',
      Action: [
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
      Resource: [
        { 'Fn::Join': ['', [
          'arn:', { Ref: 'AWS::Partition' }, ':iam::111111111111:role/auction-c2c-sandbox-identity-provider-verification',
        ]] },
        { 'Fn::Join': ['', [
          'arn:', { Ref: 'AWS::Partition' }, ':iam::111111111111:role/auction/auction-c2c-sandbox-identity-provider-verification',
        ]] },
      ],
    });
    expect(JSON.stringify(document)).not.toContain('iam:PassRole');
  });

  it('publishes role and execution-policy ARNs without creating access keys', () => {
    const template = synth();
    const outputs = JSON.stringify(template.Outputs);

    expect(outputs).toContain('BootstrapOperatorRole');
    expect(outputs).toContain('AuthCloudFormationExecutionPolicy');
    expect(resourcesOfType(template, 'AWS::IAM::AccessKey')).toHaveLength(0);
  });

  it('can be deployed as a first-stage stack without CDKToolkit or asset resources', () => {
    const template = synth();

    expect(template.Parameters).toEqual({
      OperatorUserName: expect.objectContaining({ Type: 'String' }),
    });
    expect(resourcesOfType(template, 'AWS::S3::Bucket')).toHaveLength(0);
    expect(resourcesOfType(template, 'AWS::ECR::Repository')).toHaveLength(0);
  });

  it('allows the pinned CDK deployment read policy only on the deployment role', () => {
    const boundary = resourcesOfType(synth(), 'AWS::IAM::ManagedPolicy')
      .find((resource) => resource.Properties.ManagedPolicyName === 'auction-c2c-cdk-bootstrap-boundary');
    const document = boundary?.Properties.PolicyDocument as { Statement: Array<Record<string, unknown>> };
    const statement = document.Statement.find((entry) => entry.Sid === 'AttachCdkDeploymentReadOnlyPolicy');
    expect(statement).toMatchObject({
      Effect: 'Allow',
      Action: ['iam:AttachRolePolicy', 'iam:DetachRolePolicy'],
      Resource: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':iam::111111111111:role/cdk-hnb659fds-deploy-role-111111111111-ap-southeast-1']] },
      Condition: { ArnEquals: { 'iam:PolicyARN': 'arn:aws:iam::aws:policy/AWSCloudFormationReadOnlyAccess' } },
    });
  });

  it('requires an explicit existing IAM operator user instead of trusting a historical default', () => {
    const template = synth();

    expect(template.Parameters.OperatorUserName).not.toHaveProperty('Default');
  });
});
