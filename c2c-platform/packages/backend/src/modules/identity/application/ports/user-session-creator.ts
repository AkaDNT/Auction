export interface UserSessionCreator {
  execute(userId: string, tokens: Buffer, refreshExpiresAt: Date, accessExpiresAt?: Date, attemptId?: string, csrfToken?: string): Promise<string>;
}
