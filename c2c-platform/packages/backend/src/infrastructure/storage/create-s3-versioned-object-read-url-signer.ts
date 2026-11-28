import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { S3VersionedObjectReadUrlSigner } from './s3-versioned-object-read-url-signer';

export function createS3VersionedObjectReadUrlSigner(
  bucket: string,
  responseContentType: string,
  environment: NodeJS.ProcessEnv = process.env,
): S3VersionedObjectReadUrlSigner {
  const region = environment.AWS_REGION?.trim();
  return new S3VersionedObjectReadUrlSigner(defaultProvider(), {
    ...(region ? { region } : {}),
  }, bucket, responseContentType);
}
