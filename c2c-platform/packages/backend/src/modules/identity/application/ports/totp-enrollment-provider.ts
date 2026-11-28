export type TotpEnrollmentStatus = { enrolled: boolean; preferred: boolean };

export interface TotpEnrollmentProvider {
  begin(accessToken: string): Promise<{ secretCode: string }>;
  readStatus(accessToken: string): Promise<TotpEnrollmentStatus>;
  verify(accessToken: string, userCode: string): Promise<void>;
  enable(accessToken: string): Promise<void>;
}

export interface AuthenticatedProviderSession {
  authorize(credential: string, origin: unknown, csrfToken: unknown): Promise<{ accessToken: string }>;
}
