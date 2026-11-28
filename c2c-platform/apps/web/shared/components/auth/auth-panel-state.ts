export type AuthPanelState =
  | { kind: 'loading' }
  | { kind: 'anonymous'; message: string }
  | { kind: 'unavailable'; message: string }
  | {
      kind: 'authenticated';
      emailVerified: boolean;
      sessionKind: 'USER' | 'PRIVILEGED';
      permissions: string[];
    };

export type AuthPanelCapabilities = {
  canEnrollTotp: boolean;
  canStartStepUp: boolean;
};

/** UI visibility policy; server-side authorization remains authoritative. */
export function resolveAuthPanelCapabilities(
  state: AuthPanelState,
): AuthPanelCapabilities {
  const isAuthenticated = state.kind === 'authenticated';
  const canStartStepUp =
    isAuthenticated &&
    state.sessionKind === 'USER' &&
    state.permissions.some(permission =>
      ['seller.review', 'listing.review', 'listing.suspend'].includes(permission));

  return {
    canEnrollTotp: isAuthenticated,
    canStartStepUp,
  };
}

export function resolveAuthPanelState(
  status: number | null,
  value?: unknown,
): AuthPanelState {
  if (status === null) return { kind: 'loading' };
  if (status === 401) {
    return {
      kind: 'anonymous',
      message: 'Phiên đã hết hạn hoặc bạn chưa đăng nhập.',
    };
  }
  if (status !== 200 || !value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      kind: 'unavailable',
      message: 'Chưa thể kiểm tra phiên. Hãy thử lại sau.',
    };
  }

  const session = value as Record<string, unknown>;
  if (
    typeof session.emailVerified !== 'boolean' ||
    (session.sessionKind !== 'USER' && session.sessionKind !== 'PRIVILEGED') ||
    typeof session.userId !== 'string' ||
    !Array.isArray(session.permissions) ||
    session.permissions.length > 100 ||
    session.permissions.some(permission => typeof permission !== 'string' || !permission || permission.length > 128) ||
    typeof session.expiresAt !== 'string' ||
    typeof session.absoluteExpiresAt !== 'string'
  ) {
    return { kind: 'unavailable', message: 'Phản hồi phiên không hợp lệ.' };
  }

  return {
    kind: 'authenticated',
    emailVerified: session.emailVerified,
    sessionKind: session.sessionKind,
    permissions: session.permissions as string[],
  };
}
