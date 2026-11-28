import { CognitoTotpEnrollmentClient } from './cognito-totp-enrollment-client';

describe('CognitoTotpEnrollmentClient', () => {
  it('uses access-token operations and maps provider state', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({ UserMFASettingList: ['SOFTWARE_TOKEN_MFA'], PreferredMfaSetting: 'SOFTWARE_TOKEN_MFA' })
      .mockResolvedValueOnce({ SecretCode: 'BASE32SECRET' })
      .mockResolvedValueOnce({ Status: 'SUCCESS' })
      .mockResolvedValueOnce({});
    const adapter = new CognitoTotpEnrollmentClient({ send } as never);
    await expect(adapter.readStatus('access-token')).resolves.toEqual({ enrolled: true, preferred: true });
    await expect(adapter.begin('access-token')).resolves.toEqual({ secretCode: 'BASE32SECRET' });
    await adapter.verify('access-token', '123456');
    await adapter.enable('access-token');
    expect(send).toHaveBeenCalledTimes(4);
  });
});
