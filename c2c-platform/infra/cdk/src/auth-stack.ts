import { CfnOutput, Duration, Fn, RemovalPolicy, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import { Key } from 'aws-cdk-lib/aws-kms';
import { CfnManagedLoginBranding, CfnUserPool, CfnUserPoolClient, CfnUserPoolDomain } from 'aws-cdk-lib/aws-cognito';
import { ArnPrincipal, PolicyDocument, PolicyStatement, Role } from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

export class AuthStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);
    const resourcePrefix = 'auction-c2c-sandbox';
    const pool = new CfnUserPool(this, 'UserPool', {
      userPoolName: `${resourcePrefix}-users`,
      userPoolTags: {
        Project: 'auction-c2c',
        Environment: 'sandbox',
      },
      userPoolTier: 'ESSENTIALS',
      adminCreateUserConfig: { allowAdminCreateUserOnly: true },
      usernameAttributes: ['email'],
      usernameConfiguration: { caseSensitive: false },
      mfaConfiguration: 'OPTIONAL',
      enabledMfas: ['SOFTWARE_TOKEN_MFA'],
      deletionProtection: 'ACTIVE',
      policies: { passwordPolicy: {
        minimumLength: 12, requireLowercase: true, requireUppercase: true,
        requireNumbers: true, requireSymbols: true,
      } },
    });
    pool.applyRemovalPolicy(RemovalPolicy.RETAIN);
    const client = new CfnUserPoolClient(this, 'BrowserClient', {
      clientName: `${resourcePrefix}-web`,
      userPoolId: pool.ref,
      generateSecret: false,
      explicitAuthFlows: [
        'ALLOW_USER_AUTH',
        'ALLOW_USER_SRP_AUTH',
      ],
      allowedOAuthFlows: ['code'],
      allowedOAuthFlowsUserPoolClient: true,
      allowedOAuthScopes: ['openid', 'email', 'aws.cognito.signin.user.admin'],
      supportedIdentityProviders: ['COGNITO'],
      enableTokenRevocation: true,
      preventUserExistenceErrors: 'ENABLED',
      accessTokenValidity: 15,
      idTokenValidity: 15,
      refreshTokenValidity: 7,
      tokenValidityUnits: {
        accessToken: 'minutes',
        idToken: 'minutes',
        refreshToken: 'days',
      },
      refreshTokenRotation: {
        feature: 'ENABLED',
        retryGracePeriodSeconds: 10,
      },
      callbackUrLs: ['http://localhost:3000/api/auth/callback', 'http://localhost:3000/api/auth/step-up/callback'],
      logoutUrLs: ['http://localhost:3000/'],
    });
    const domain = new CfnUserPoolDomain(this, 'LoginDomain', {
      domain: `${resourcePrefix}-${this.account}`,
      userPoolId: pool.ref,
      managedLoginVersion: 2,
    });
    const branding = new CfnManagedLoginBranding(this, 'WebLoginBranding', {
      userPoolId: pool.ref,
      clientId: client.ref,
      useCognitoProvidedValues: true,
    });
    branding.addResourceDependency(domain);
    const identityTokenKey = new Key(this, 'IdentityTokenKey', {
      description: `${resourcePrefix}: identity token envelope encryption`,
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    Tags.of(identityTokenKey).add('Project', 'auction-c2c');
    Tags.of(identityTokenKey).add('Environment', 'sandbox');
    identityTokenKey.addAlias(`alias/${resourcePrefix}-identity`);

    const commonContext = {
      'kms:EncryptionContext:application': 'auction-c2c',
      'kms:EncryptionContext:component': 'identity',
      'kms:EncryptionContext:environment': 'sandbox',
      'kms:EncryptionContext:schemaVersion': '1',
    };
    const contextPermissions = [
      {
        purpose: 'provider-tokens',
        requiredKeys: ['sessionId', 'userId'],
        allowedKeys: ['application', 'component', 'environment', 'purpose', 'schemaVersion', 'sessionId', 'userId'],
      },
      {
        purpose: 'login-attempt',
        requiredKeys: ['attemptId', 'bindingHash'],
        allowedKeys: ['application', 'component', 'environment', 'purpose', 'schemaVersion', 'attemptId', 'bindingHash'],
      },
    ].map(({ purpose, requiredKeys, allowedKeys }) => new PolicyStatement({
      actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
      resources: [identityTokenKey.keyArn],
      conditions: {
        StringEquals: {
          ...commonContext,
          'kms:EncryptionContext:purpose': purpose,
        },
        'ForAllValues:StringEquals': {
          'kms:EncryptionContextKeys': allowedKeys,
        },
        Null: Object.fromEntries(requiredKeys.map((key) => [`kms:EncryptionContext:${key}`, 'false'])),
      },
    }));

    const verificationRole = new Role(this, 'IdentityProviderVerificationRole', {
      roleName: `${resourcePrefix}-identity-provider-verification`,
      path: '/auction/',
      description: 'Operator-only sandbox principal for live Cognito/KMS identity verification; not an application runtime role.',
      assumedBy: new ArnPrincipal(Fn.sub(
        'arn:${AWS::Partition}:iam::${AWS::AccountId}:user/s003-owner-console',
      )).withConditions({
        Bool: { 'aws:MultiFactorAuthPresent': 'true' },
        NumericLessThanEquals: { 'aws:MultiFactorAuthAge': '300' },
      }),
      maxSessionDuration: Duration.hours(1),
      inlinePolicies: {
        'identity-provider-verification-access': new PolicyDocument({
          statements: [
            new PolicyStatement({
              actions: ['cognito-idp:AdminUserGlobalSignOut'],
              resources: [pool.attrArn],
            }),
            ...contextPermissions,
          ],
        }),
      },
    });
    Tags.of(verificationRole).add('Project', 'auction-c2c');
    Tags.of(verificationRole).add('Environment', 'sandbox');

    new CfnOutput(this, 'CognitoUserPoolId', {
      description: 'Cognito user pool ID for the identity runtime.',
      value: pool.ref,
    });
    new CfnOutput(this, 'CognitoBrowserClientId', {
      description: 'Public Cognito application client ID used by the web BFF.',
      value: client.ref,
    });
    new CfnOutput(this, 'CognitoIssuer', {
      description: 'Trusted issuer for Cognito JWT verification.',
      value: `https://cognito-idp.${this.region}.${this.urlSuffix}/${pool.ref}`,
    });
    new CfnOutput(this, 'CognitoManagedLoginBaseUrl', {
      description: 'Managed Login origin used for OAuth endpoints and browser redirects.',
      value: `https://${resourcePrefix}-${this.account}.auth.${this.region}.amazoncognito.com`,
    });
    new CfnOutput(this, 'IdentityKmsKeyArn', {
      description: 'KMS key ARN used for identity provider-token envelope encryption.',
      value: identityTokenKey.keyArn,
    });
    new CfnOutput(this, 'IdentityProviderVerificationRoleArn', {
      description: 'Operator-only sandbox role for live identity-provider verification; not an application runtime role.',
      value: verificationRole.roleArn,
    });
  }
}
