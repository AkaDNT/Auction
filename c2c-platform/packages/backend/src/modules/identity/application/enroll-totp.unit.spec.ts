import { BeginTotpEnrollment, CompleteTotpEnrollment } from './enroll-totp';
import type { AuthenticatedProviderSession, TotpEnrollmentProvider } from './ports/totp-enrollment-provider';

describe('TOTP enrollment use cases', () => {
  const session = { authorize: jest.fn() } as jest.Mocked<AuthenticatedProviderSession>;
  const provider = { begin: jest.fn(), readStatus: jest.fn(), verify: jest.fn(),
    enable: jest.fn() } as jest.Mocked<TotpEnrollmentProvider>;

  beforeEach(() => { jest.resetAllMocks(); session.authorize.mockResolvedValue({ accessToken: 'access-token' }); });

  it('begins enrollment only after session and CSRF authorization', async () => {
    provider.readStatus.mockResolvedValue({ enrolled: false, preferred: false });
    provider.begin.mockResolvedValue({ secretCode: 'BASE32SECRET' });
    await expect(new BeginTotpEnrollment(session, provider).execute('credential', 'origin', 'csrf'))
      .resolves.toEqual({ secretCode: 'BASE32SECRET' });
    expect(session.authorize).toHaveBeenCalledWith('credential', 'origin', 'csrf');
    expect(provider.begin).toHaveBeenCalledWith('access-token');
  });

  it('retries a partial completion by skipping verification when Cognito already enrolled TOTP', async () => {
    provider.readStatus.mockResolvedValue({ enrolled: true, preferred: false });
    await expect(new CompleteTotpEnrollment(session, provider)
      .execute('credential', 'origin', 'csrf', '123456')).resolves.toEqual({ enrolled: true });
    expect(provider.verify).not.toHaveBeenCalled();
    expect(provider.enable).toHaveBeenCalledWith('access-token');
  });

  it('verifies before enabling a new enrollment', async () => {
    provider.readStatus.mockResolvedValue({ enrolled: false, preferred: false });
    await new CompleteTotpEnrollment(session, provider).execute('credential', 'origin', 'csrf', '123456');
    expect(provider.verify.mock.invocationCallOrder[0]).toBeLessThan(provider.enable.mock.invocationCallOrder[0]);
  });
});
