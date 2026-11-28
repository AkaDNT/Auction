import { TotpAlreadyEnrolledError } from './errors/totp-enrollment.errors';
import type { AuthenticatedProviderSession, TotpEnrollmentProvider } from './ports/totp-enrollment-provider';

export class BeginTotpEnrollment {
  constructor(private readonly session: AuthenticatedProviderSession,
    private readonly provider: TotpEnrollmentProvider) {}

  async execute(credential: string, origin: unknown, csrfToken: unknown) {
    const { accessToken } = await this.session.authorize(credential, origin, csrfToken);
    const status = await this.provider.readStatus(accessToken);
    if (status.enrolled) throw new TotpAlreadyEnrolledError();
    return this.provider.begin(accessToken);
  }
}

export class CompleteTotpEnrollment {
  constructor(private readonly session: AuthenticatedProviderSession,
    private readonly provider: TotpEnrollmentProvider) {}

  async execute(credential: string, origin: unknown, csrfToken: unknown, userCode: string) {
    const { accessToken } = await this.session.authorize(credential, origin, csrfToken);
    const status = await this.provider.readStatus(accessToken);
    if (!status.enrolled) await this.provider.verify(accessToken, userCode);
    if (!status.preferred) await this.provider.enable(accessToken);
    return { enrolled: true as const };
  }
}
