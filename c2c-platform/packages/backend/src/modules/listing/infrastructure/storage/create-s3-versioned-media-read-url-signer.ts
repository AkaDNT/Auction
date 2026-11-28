import { defaultProvider } from '@aws-sdk/credential-provider-node';

import { S3VersionedMediaReadUrlSigner } from './s3-versioned-media-read-url-signer';

export function createS3VersionedMediaReadUrlSigner(
  environment: NodeJS.ProcessEnv = process.env,
): S3VersionedMediaReadUrlSigner {
  const region = environment.AWS_REGION?.trim();
  const processedBucket = environment.MEDIA_PROCESSED_BUCKET?.trim() ?? '';
  return new S3VersionedMediaReadUrlSigner(defaultProvider(), {
    ...(region ? { region } : {}),
  }, processedBucket);
}
