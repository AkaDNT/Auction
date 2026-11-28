import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { AuthStack } from './auth-stack';

describe('authentication infrastructure', () => {
  it('connects managed login domain and default branding to the pool and web client', () => {
    const template = Template.fromStack(new AuthStack(new App(), 'AuthTest', {
      env: { account: '111111111111', region: 'ap-southeast-1' },
    }));
    template.hasResourceProperties('AWS::Cognito::UserPoolDomain', {
      Domain: 'auction-c2c-sandbox-111111111111',
      ManagedLoginVersion: 2,
      UserPoolId: { Ref: 'UserPool' },
    });
    template.hasResourceProperties('AWS::Cognito::ManagedLoginBranding', {
      UserPoolId: { Ref: 'UserPool' },
      ClientId: { Ref: 'BrowserClient' },
      UseCognitoProvidedValues: true,
    });
  });
  it('names sandbox resources by project, environment and responsibility', () => {
    const template = Template.fromStack(new AuthStack(new App(), 'AuthTest', {
      env: { account: '111111111111', region: 'ap-southeast-1' },
    }));
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      UserPoolName: 'auction-c2c-sandbox-users',
    });
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'auction-c2c-sandbox-web',
    });
  });
  it('uses code-only OAuth without a client secret and supports TOTP without SMS', () => {
    const template = Template.fromStack(new AuthStack(new App(), 'AuthTest', {
      env: { account: '111111111111', region: 'ap-southeast-1' },
    }));
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      MfaConfiguration: 'OPTIONAL',
      EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
    });
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      GenerateSecret: false,
      ExplicitAuthFlows: [
        'ALLOW_USER_AUTH',
        'ALLOW_USER_SRP_AUTH',
      ],
      AllowedOAuthFlows: ['code'],
      AllowedOAuthFlowsUserPoolClient: true,
      AllowedOAuthScopes: ['openid', 'email', 'aws.cognito.signin.user.admin'],
      EnableTokenRevocation: true,
      CallbackURLs: ['http://localhost:3000/api/auth/callback', 'http://localhost:3000/api/auth/step-up/callback'],
      LogoutURLs: ['http://localhost:3000/'],
    });
    template.resourceCountIs('AWS::EC2::Instance', 0);
    template.resourceCountIs('AWS::IAM::Role', 1);
  });

  it('pins short-lived tokens and rotates refresh tokens with the approved grace period', () => {
    const template = Template.fromStack(new AuthStack(new App(), 'AuthTest', {
      env: { account: '111111111111', region: 'ap-southeast-1' },
    }));

    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      AccessTokenValidity: 15,
      IdTokenValidity: 15,
      RefreshTokenValidity: 7,
      TokenValidityUnits: {
        AccessToken: 'minutes',
        IdToken: 'minutes',
        RefreshToken: 'days',
      },
      RefreshTokenRotation: {
        Feature: 'ENABLED',
        RetryGracePeriodSeconds: 10,
      },
    });
  });
  it('retains an encrypted token key with automatic rotation', () => {
    const stack = new AuthStack(new App(), 'AuthTest', {
      env: { account: '111111111111', region: 'ap-southeast-1' },
    });
    Template.fromStack(stack).hasResource('AWS::KMS::Key', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: { EnableKeyRotation: true },
    });
    Template.fromStack(stack).hasResourceProperties('AWS::KMS::Alias', {
      AliasName: 'alias/auction-c2c-sandbox-identity',
    });
  });

  it('tags the user pool and identity key for the scoped CloudFormation execution policy', () => {
    const template = Template.fromStack(new AuthStack(new App(), 'AuthTest', {
      env: { account: '111111111111', region: 'ap-southeast-1' },
    }));

    template.hasResourceProperties('AWS::Cognito::UserPool', {
      UserPoolTags: {
        Environment: 'sandbox',
        Project: 'auction-c2c',
      },
    });
    template.hasResourceProperties('AWS::KMS::Key', {
      Tags: Match.arrayWith([
        { Key: 'Environment', Value: 'sandbox' },
        { Key: 'Project', Value: 'auction-c2c' },
      ]),
    });
  });

  it('publishes the non-secret deployment values required by identity runtime composition', () => {
    const template = Template.fromStack(new AuthStack(new App(), 'AuthTest', {
      env: { account: '111111111111', region: 'ap-southeast-1' },
    }));

    template.hasOutput('CognitoUserPoolId', { Value: { Ref: 'UserPool' } });
    template.hasOutput('CognitoBrowserClientId', { Value: { Ref: 'BrowserClient' } });
    template.hasOutput('CognitoIssuer', {
      Value: { 'Fn::Join': ['', [
        'https://cognito-idp.ap-southeast-1.',
        { Ref: 'AWS::URLSuffix' },
        '/',
        { Ref: 'UserPool' },
      ]] },
    });
    template.hasOutput('CognitoManagedLoginBaseUrl', {
      Value: 'https://auction-c2c-sandbox-111111111111.auth.ap-southeast-1.amazoncognito.com',
    });
    template.hasOutput('IdentityKmsKeyArn', {
      Value: { 'Fn::GetAtt': [Match.stringLikeRegexp('IdentityTokenKey'), 'Arn'] },
    });
  });

  it('creates an MFA-gated verification role with only scoped Cognito and contextual KMS permissions', () => {
    const template = Template.fromStack(new AuthStack(new App(), 'AuthTest', {
      env: { account: '111111111111', region: 'ap-southeast-1' },
    }));

    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'auction-c2c-sandbox-identity-provider-verification',
      AssumeRolePolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([Match.objectLike({
          Effect: 'Allow',
          Principal: { AWS: {
            'Fn::Sub': 'arn:${AWS::Partition}:iam::${AWS::AccountId}:user/s003-owner-console',
          } },
          Action: 'sts:AssumeRole',
          Condition: {
            Bool: { 'aws:MultiFactorAuthPresent': 'true' },
            NumericLessThanEquals: { 'aws:MultiFactorAuthAge': '300' },
          },
        })]),
      }),
      Policies: Match.arrayWith([Match.objectLike({
        PolicyName: 'identity-provider-verification-access',
        PolicyDocument: Match.objectLike({
          Statement: Match.arrayWith([
            Match.objectLike({
              Effect: 'Allow',
              Action: 'cognito-idp:AdminUserGlobalSignOut',
              Resource: { 'Fn::GetAtt': ['UserPool', 'Arn'] },
            }),
            Match.objectLike({
              Effect: 'Allow',
              Action: ['kms:Decrypt', 'kms:GenerateDataKey'],
              Resource: { 'Fn::GetAtt': [Match.stringLikeRegexp('IdentityTokenKey'), 'Arn'] },
              Condition: Match.objectLike({
                StringEquals: Match.objectLike({
                  'kms:EncryptionContext:application': 'auction-c2c',
                  'kms:EncryptionContext:component': 'identity',
                  'kms:EncryptionContext:environment': 'sandbox',
                  'kms:EncryptionContext:purpose': 'provider-tokens',
                  'kms:EncryptionContext:schemaVersion': '1',
                }),
                'ForAllValues:StringEquals': Match.objectLike({
                  'kms:EncryptionContextKeys': [
                    'application', 'component', 'environment', 'purpose', 'schemaVersion', 'sessionId', 'userId',
                  ],
                }),
                Null: Match.objectLike({
                  'kms:EncryptionContext:sessionId': 'false',
                  'kms:EncryptionContext:userId': 'false',
                }),
              }),
            }),
            Match.objectLike({
              Effect: 'Allow',
              Action: ['kms:Decrypt', 'kms:GenerateDataKey'],
              Resource: { 'Fn::GetAtt': [Match.stringLikeRegexp('IdentityTokenKey'), 'Arn'] },
              Condition: Match.objectLike({
                StringEquals: Match.objectLike({
                  'kms:EncryptionContext:application': 'auction-c2c',
                  'kms:EncryptionContext:component': 'identity',
                  'kms:EncryptionContext:environment': 'sandbox',
                  'kms:EncryptionContext:purpose': 'login-attempt',
                  'kms:EncryptionContext:schemaVersion': '1',
                }),
                'ForAllValues:StringEquals': Match.objectLike({
                  'kms:EncryptionContextKeys': [
                    'application', 'component', 'environment', 'purpose', 'schemaVersion', 'attemptId', 'bindingHash',
                  ],
                }),
                Null: Match.objectLike({
                  'kms:EncryptionContext:attemptId': 'false',
                  'kms:EncryptionContext:bindingHash': 'false',
                }),
              }),
            }),
          ]),
        }),
      })]),
    });
    const roles = Object.values(template.findResources('AWS::IAM::Role')) as Array<{
      Properties: {
        AssumeRolePolicyDocument: { Statement: unknown[] };
        Policies: Array<{ PolicyDocument: { Statement: Array<{ Action: string | string[] }> } }>;
      };
    }>;
    expect(roles).toHaveLength(1);
    expect(roles[0].Properties.AssumeRolePolicyDocument.Statement).toHaveLength(1);
    expect(roles[0].Properties.Policies).toHaveLength(1);
    const permissions = roles[0].Properties.Policies[0].PolicyDocument.Statement;
    expect(permissions).toHaveLength(3);
    expect(permissions.map((statement) => statement.Action)).toEqual([
      'cognito-idp:AdminUserGlobalSignOut',
      ['kms:Decrypt', 'kms:GenerateDataKey'],
      ['kms:Decrypt', 'kms:GenerateDataKey'],
    ]);
    expect(JSON.stringify(roles)).not.toContain('cognito-idp:RevokeToken');
    template.resourceCountIs('AWS::IAM::Role', 1);
    template.hasOutput('IdentityProviderVerificationRoleArn', {
      Value: { 'Fn::GetAtt': [Match.stringLikeRegexp('IdentityProviderVerificationRole'), 'Arn'] },
    });
  });
});
