import type { BootstrapAdministratorRequest } from './bootstrap-administrator';

export function assertBootstrapAllowlist(
  request: BootstrapAdministratorRequest,
  allowlist: string | undefined,
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(allowlist ?? 'null');
  } catch {
    throw new Error('Bootstrap identity is not allowlisted.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Bootstrap identity is not allowlisted.');
  }
  const target = parsed as Record<string, unknown>;
  if (!request.userId || !request.provider || !request.subject ||
      target.userId !== request.userId || target.provider !== request.provider ||
      target.subject !== request.subject) {
    throw new Error('Bootstrap identity is not allowlisted.');
  }
}
