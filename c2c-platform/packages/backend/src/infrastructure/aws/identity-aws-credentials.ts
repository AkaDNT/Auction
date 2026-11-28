import { fromIni } from '@aws-sdk/credential-provider-ini';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

export function createIdentityAwsCredentialsProvider(profile: string, expectedMfaSerial: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(profile) ||
      !/^arn:aws:iam::\d{12}:mfa\/[A-Za-z0-9+=,.@_-]+$/.test(expectedMfaSerial)) {
    throw new Error('Sandbox AWS credential profile configuration is invalid.');
  }

  return shareIdentityAwsCredentials(fromIni({ profile, mfaCodeProvider: createMfaCodeProvider(expectedMfaSerial) }));
}

export type IdentityAwsCredentialsProvider = ReturnType<typeof fromIni>;

/** Share a single resolution across SDK clients; refresh before either client needs it. */
export function shareIdentityAwsCredentials(source: IdentityAwsCredentialsProvider): IdentityAwsCredentialsProvider {
  let cached: Awaited<ReturnType<IdentityAwsCredentialsProvider>> | undefined;
  let pending: ReturnType<IdentityAwsCredentialsProvider> | undefined;
  return async () => {
    if (cached && (!cached.expiration || cached.expiration.getTime() > Date.now() + 300_000)) return cached;
    if (!pending) {
      pending = source().then(value => { cached = value; return value; }).finally(() => { pending = undefined; });
    }
    return pending;
  };
}

function createMfaCodeProvider(expectedSerial: string) {
  return async (actualSerial: string): Promise<string> => {
    if (actualSerial !== expectedSerial) {
      throw new Error('Sandbox AWS profile MFA device does not match the approved device.');
    }
    if (!stdin.isTTY || !stdout.isTTY) {
      throw new Error('Interactive MFA input is required for sandbox AWS credentials.');
    }
    const prompt = createInterface({ input: stdin, output: stdout });
    try {
      const code = (await prompt.question(`Enter AWS MFA code for ${actualSerial}: `)).trim();
      if (!/^\d{6,8}$/.test(code)) throw new Error('AWS MFA code format is invalid.');
      return code;
    } finally {
      prompt.close();
    }
  };
}
