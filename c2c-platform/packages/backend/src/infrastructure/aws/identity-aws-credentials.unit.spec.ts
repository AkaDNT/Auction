import { shareIdentityAwsCredentials } from './identity-aws-credentials';

describe('Shared identity AWS credentials', () => {
  it('shares concurrent resolutions and refreshes credentials before expiration', async () => {
    const source = jest.fn(async () => ({ accessKeyId: 'FIXTURE', secretAccessKey: 'fixture',
      expiration: new Date(Date.now() + 3_600_000) }));
    const provider = shareIdentityAwsCredentials(source);
    const [first, second] = await Promise.all([provider(), provider()]);
    expect(first).toBe(second);
    expect(source).toHaveBeenCalledTimes(1);
    const now = jest.spyOn(Date, 'now').mockReturnValue(first.expiration!.getTime() - 60_000);
    try {
      await provider();
      expect(source).toHaveBeenCalledTimes(2);
    } finally { now.mockRestore(); }
  });

  it('does not cache a rejected credential resolution', async () => {
    const source = jest.fn().mockRejectedValueOnce(new Error('expired fixture'))
      .mockResolvedValueOnce({ accessKeyId: 'FIXTURE', secretAccessKey: 'fixture' });
    const provider = shareIdentityAwsCredentials(source);
    await expect(provider()).rejects.toThrow('expired fixture');
    await expect(provider()).resolves.toMatchObject({ accessKeyId: 'FIXTURE' });
    expect(source).toHaveBeenCalledTimes(2);
  });
});
