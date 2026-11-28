export type SandboxModeratorGrantRequest = {
  operationId: string;
  provider: string;
  operatorReference: string;
  reason: string;
  confirmation: string;
};

export type SandboxModeratorGrantResult = 'GRANTED' | 'ALREADY_GRANTED';

export interface SandboxModeratorGrantPort {
  grantToOnlyActiveIdentity(
    request: SandboxModeratorGrantRequest,
  ): Promise<SandboxModeratorGrantResult>;
}
