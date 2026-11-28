import { defaultProvider } from '@aws-sdk/credential-provider-node';

import { S3UploadCapabilitySigner } from './s3-upload-capability-signer';

/** Builds the signer with the AWS SDK default chain (task role in AWS, local profile for development). */
export function createS3UploadCapabilitySigner(
  environment: NodeJS.ProcessEnv = process.env,
): S3UploadCapabilitySigner {
  const region = environment.AWS_REGION?.trim();
  return new S3UploadCapabilitySigner(defaultProvider(), {
    ...(region ? { region } : {}),
  });
}
