import type { KMSClient } from '@aws-sdk/client-kms';

import { KmsEnvelopeTokenCipher } from './kms-envelope-token-cipher';

const deployedModes = new Set(['sandbox', 'staging', 'production']);

export function createDeployedTokenCipher(
  environment: NodeJS.ProcessEnv,
  kms: KMSClient,
): KmsEnvelopeTokenCipher {
  const mode = environment.IDENTITY_MODE?.trim();
  const region = environment.AWS_REGION?.trim();
  const keyId = environment.IDENTITY_KMS_KEY_ID?.trim();
  const keyArn = keyId && /^arn:aws:kms:([a-z0-9-]+):\d{12}:key\/[0-9a-f-]{36}$/.exec(keyId);

  if (
    !mode ||
    !deployedModes.has(mode) ||
    !region ||
    !keyId ||
    !keyArn ||
    keyArn[1] !== region ||
    environment.IDENTITY_LOCAL_KEY?.trim()
  ) {
    throw new Error('Deployed identity token cipher configuration is invalid.');
  }

  return new KmsEnvelopeTokenCipher(kms, keyId, mode);
}
