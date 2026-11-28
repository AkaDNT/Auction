export type VerifiedExternalIdentity = {
  provider: string;
  subject: string;
  emailVerified: boolean;
  providerUsername?: string;
};

export interface IdentityTokenVerifier {
  verifyPair(
    idToken: string,
    accessToken: string,
    expectedNonce: string,
  ): Promise<VerifiedExternalIdentity>;
}
