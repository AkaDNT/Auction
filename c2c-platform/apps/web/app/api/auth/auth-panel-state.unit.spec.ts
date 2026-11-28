import {
  resolveAuthPanelCapabilities,
  resolveAuthPanelState,
} from '../../../shared/components/auth/auth-panel-state';

describe('authentication panel state', () => {
  it('distinguishes an anonymous or expired session from an unavailable service', () => {
    expect(resolveAuthPanelState(401)).toEqual({
      kind: 'anonymous',
      message: 'Phiên đã hết hạn hoặc bạn chưa đăng nhập.',
    });
    expect(resolveAuthPanelState(503)).toEqual({
      kind: 'unavailable',
      message: 'Chưa thể kiểm tra phiên. Hãy thử lại sau.',
    });
  });

  it('accepts only the bounded authenticated session projection', () => {
    expect(
      resolveAuthPanelState(200, {
        userId: 'f662d8c8-f786-4adc-b67d-7815828471ab',
        emailVerified: true,
        sessionKind: 'USER',
        permissions: ['seller.review'],
        expiresAt: '2026-11-14T06:00:00.000Z',
        absoluteExpiresAt: '2026-11-20T06:00:00.000Z',
      }),
    ).toEqual({
      kind: 'authenticated',
      emailVerified: true,
      sessionKind: 'USER',
      permissions: ['seller.review'],
    });

    expect(resolveAuthPanelState(200, { emailVerified: true })).toEqual({
      kind: 'unavailable',
      message: 'Phản hồi phiên không hợp lệ.',
    });
  });

  it('allows every authenticated user to enroll MFA while reserving step-up for reviewers', () => {
    const ordinaryUser = resolveAuthPanelState(200, {
      userId: 'f662d8c8-f786-4adc-b67d-7815828471ab', emailVerified: true,
      sessionKind: 'USER', permissions: [], expiresAt: '2026-11-14T06:00:00.000Z',
      absoluteExpiresAt: '2026-11-20T06:00:00.000Z',
    });
    const reviewer = resolveAuthPanelState(200, {
      userId: 'f662d8c8-f786-4adc-b67d-7815828471ab', emailVerified: true,
      sessionKind: 'USER', permissions: ['seller.review'], expiresAt: '2026-11-14T06:00:00.000Z',
      absoluteExpiresAt: '2026-11-20T06:00:00.000Z',
    });
    expect(ordinaryUser).toMatchObject({ kind: 'authenticated', sessionKind: 'USER', permissions: [] });
    expect(reviewer).toMatchObject({ kind: 'authenticated', sessionKind: 'USER', permissions: ['seller.review'] });
  });

  it('lets any authenticated user enroll TOTP but reserves step-up for reviewers', () => {
    const ordinaryUser = resolveAuthPanelState(200, {
      userId: 'f662d8c8-f786-4adc-b67d-7815828471ab', emailVerified: true,
      sessionKind: 'USER', permissions: [], expiresAt: '2026-11-14T06:00:00.000Z',
      absoluteExpiresAt: '2026-11-20T06:00:00.000Z',
    });
    const reviewer = resolveAuthPanelState(200, {
      userId: 'f662d8c8-f786-4adc-b67d-7815828471ab', emailVerified: true,
      sessionKind: 'USER', permissions: ['seller.review'], expiresAt: '2026-11-14T06:00:00.000Z',
      absoluteExpiresAt: '2026-11-20T06:00:00.000Z',
    });
    const privilegedReviewer = resolveAuthPanelState(200, {
      userId: 'f662d8c8-f786-4adc-b67d-7815828471ab', emailVerified: true,
      sessionKind: 'PRIVILEGED', permissions: ['seller.review'], expiresAt: '2026-11-14T06:00:00.000Z',
      absoluteExpiresAt: '2026-11-20T06:00:00.000Z',
    });

    expect(resolveAuthPanelCapabilities(ordinaryUser)).toEqual({
      canEnrollTotp: true,
      canStartStepUp: false,
    });
    expect(resolveAuthPanelCapabilities(reviewer)).toEqual({
      canEnrollTotp: true,
      canStartStepUp: true,
    });
    expect(resolveAuthPanelCapabilities(privilegedReviewer)).toEqual({
      canEnrollTotp: true,
      canStartStepUp: false,
    });
  });

  it('allows listing moderators and administrators to start step-up for privileged commands', () => {
    for (const permission of ['listing.review', 'listing.suspend']) {
      const reviewer = resolveAuthPanelState(200, {
        userId: 'f662d8c8-f786-4adc-b67d-7815828471ab', emailVerified: true,
        sessionKind: 'USER', permissions: [permission], expiresAt: '2026-11-14T06:00:00.000Z',
        absoluteExpiresAt: '2026-11-20T06:00:00.000Z',
      });
      expect(resolveAuthPanelCapabilities(reviewer).canStartStepUp).toBe(true);
    }
  });
});
