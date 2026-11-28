import { createIdentityAwsCredentialsProvider, type IdentityAwsCredentialsProvider } from '../../../../infrastructure/aws/identity-aws-credentials';

export type CognitoSignOutConfig =
  | { region: string; userPoolId: string; clientId: string; deploymentMode: 'local'; endpoint: string }
  | { region: string; userPoolId: string; clientId: string; deploymentMode: 'sandbox';
      awsProfile: string; awsMfaSerial: string; endpoint?: never }
  | { region: string; userPoolId: string; clientId: string; deploymentMode: 'production'; endpoint?: never };

export class CognitoSignOutClient {
  private readonly client: CognitoIdentityProviderClient;
  constructor(private readonly config: CognitoSignOutConfig, credentials?: IdentityAwsCredentialsProvider) {
    if (!/^[a-z]{2}(?:-[a-z]+)+-\d$/.test(config.region) ||
        !config.userPoolId.startsWith(`${config.region}_`) || !/^[\w-]+$/.test(config.userPoolId) ||
        !config.clientId.trim() || !['local', 'sandbox', 'production'].includes(config.deploymentMode)) {
      throw new Error('Sign-out client configuration is invalid.');
    }
    if (config.deploymentMode !== 'local' && config.endpoint !== undefined) {
      throw new Error('Custom production sign-out endpoint is forbidden.');
    }
    if (config.deploymentMode === 'sandbox' &&
        (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(config.awsProfile) ||
         !/^arn:aws:iam::\d{12}:mfa\/[A-Za-z0-9+=,.@_-]+$/.test(config.awsMfaSerial))) {
      throw new Error('Sandbox sign-out AWS profile configuration is invalid.');
    }
    if (config.deploymentMode === 'local') {
      const endpoint = new URL(config.endpoint ?? '');
      if (endpoint.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) ||
          endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') {
        throw new Error('Local sign-out endpoint must be loopback.');
      }
    }
    this.client = new CognitoIdentityProviderClient({ region: config.region, maxAttempts: 1,
      ...(config.deploymentMode === 'local' ? { endpoint: config.endpoint,
        credentials: { accessKeyId: 'LOCAL_FIXTURE_ONLY', secretAccessKey: 'local-fixture-not-an-aws-secret' } } : {}),
      ...(config.deploymentMode === 'sandbox' ? {
        credentials: credentials ?? createIdentityAwsCredentialsProvider(config.awsProfile, config.awsMfaSerial),
      } : {}) });
  }
  async globalSignOut(username: string): Promise<'SUCCEEDED' | 'UNKNOWN'> {
    if (!username || username.length > 128 || /[\s\p{Cc}]/u.test(username)) throw new Error('Verified provider username is required.');
    try {
      await this.client.send(new AdminUserGlobalSignOutCommand({ UserPoolId: this.config.userPoolId, Username: username }),
        { abortSignal: AbortSignal.timeout(5000) });
      return 'SUCCEEDED';
    } catch { return 'UNKNOWN'; }
  }
  async revokeRefreshToken(token: string): Promise<'SUCCEEDED' | 'UNKNOWN'> {
    if (!token) throw new Error('Provider refresh token is required.');
    try {
      await this.client.send(new RevokeTokenCommand({ ClientId: this.config.clientId, Token: token }),
        { abortSignal: AbortSignal.timeout(5000) });
      return 'SUCCEEDED';
    } catch { return 'UNKNOWN'; }
  }
  destroy(): void { this.client.destroy(); }
}
import { AdminUserGlobalSignOutCommand, CognitoIdentityProviderClient, RevokeTokenCommand } from '@aws-sdk/client-cognito-identity-provider';
