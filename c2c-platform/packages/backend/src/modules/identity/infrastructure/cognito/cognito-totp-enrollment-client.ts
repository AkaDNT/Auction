import {
  AssociateSoftwareTokenCommand,
  CognitoIdentityProviderClient,
  GetUserCommand,
  SetUserMFAPreferenceCommand,
  VerifySoftwareTokenCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { IdentityProviderUnavailableError, InvalidIdentityTokenError } from '../../application/errors/identity-verification.errors';
import { TotpCodeRejectedError } from '../../application/errors/totp-enrollment.errors';
import type { TotpEnrollmentProvider } from '../../application/ports/totp-enrollment-provider';

export class CognitoTotpEnrollmentClient implements TotpEnrollmentProvider {
  constructor(private readonly client: CognitoIdentityProviderClient) {}

  async begin(accessToken: string): Promise<{ secretCode: string }> {
    try {
      const response = await this.client.send(new AssociateSoftwareTokenCommand({ AccessToken: accessToken }));
      if (!response.SecretCode || !/^[A-Z2-7]+$/i.test(response.SecretCode)) throw new IdentityProviderUnavailableError();
      return { secretCode: response.SecretCode };
    } catch (error) { throw this.translate(error); }
  }

  async readStatus(accessToken: string) {
    try {
      const response = await this.client.send(new GetUserCommand({ AccessToken: accessToken }));
      return { enrolled: response.UserMFASettingList?.includes('SOFTWARE_TOKEN_MFA') ?? false,
        preferred: response.PreferredMfaSetting === 'SOFTWARE_TOKEN_MFA' };
    } catch (error) { throw this.translate(error); }
  }

  async verify(accessToken: string, userCode: string): Promise<void> {
    try {
      const response = await this.client.send(new VerifySoftwareTokenCommand({ AccessToken: accessToken, UserCode: userCode }));
      if (response.Status !== 'SUCCESS') throw new TotpCodeRejectedError();
    } catch (error) { throw this.translate(error, true); }
  }

  async enable(accessToken: string): Promise<void> {
    try {
      await this.client.send(new SetUserMFAPreferenceCommand({ AccessToken: accessToken,
        SoftwareTokenMfaSettings: { Enabled: true, PreferredMfa: true } }));
    } catch (error) { throw this.translate(error); }
  }

  destroy(): void { this.client.destroy(); }

  private translate(error: unknown, verification = false): Error {
    if (error instanceof IdentityProviderUnavailableError || error instanceof TotpCodeRejectedError) return error;
    const name = error instanceof Error ? error.name : '';
    if (name === 'NotAuthorizedException' || name === 'UserNotFoundException') return new InvalidIdentityTokenError();
    if (verification && (name === 'CodeMismatchException' || name === 'EnableSoftwareTokenMFAException')) {
      return new TotpCodeRejectedError();
    }
    return new IdentityProviderUnavailableError();
  }
}
