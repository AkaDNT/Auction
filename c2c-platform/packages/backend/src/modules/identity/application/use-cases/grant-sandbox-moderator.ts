import type {
  SandboxModeratorGrantPort,
  SandboxModeratorGrantRequest,
  SandboxModeratorGrantResult,
} from '../ports/sandbox-moderator-grant';

export const SANDBOX_MODERATOR_GRANT_CONFIRMATION =
  'GRANT MODERATOR TO ONLY ACTIVE SANDBOX COGNITO USER';

export class GrantSandboxModerator {
  constructor(private readonly grant: SandboxModeratorGrantPort) {}

  execute(request: SandboxModeratorGrantRequest): Promise<SandboxModeratorGrantResult> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(request.operationId) ||
        !request.provider.trim() || !request.operatorReference.trim() ||
        !request.reason.trim() || request.confirmation !== SANDBOX_MODERATOR_GRANT_CONFIRMATION) {
      throw new Error('Sandbox moderator grant confirmation and provenance are required.');
    }

    return this.grant.grantToOnlyActiveIdentity(request);
  }
}
