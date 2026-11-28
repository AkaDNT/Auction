import { GetObjectCommand, S3Client, type S3ClientConfig } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const URL_TTL_SECONDS = 60;

export type ObjectReadSigningCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: Date;
};

export type ObjectReadCredentialsProvider = () => Promise<ObjectReadSigningCredentials>;

export type VersionedObjectReference = {
  bucket: string;
  key: string;
  versionId: string;
};

export type SignedObjectReadUrl = { url: string; expiresAt: string };

export class InvalidObjectReadSigningDetailsError extends Error {
  constructor() {
    super('Private object signing details are invalid or expired.');
    this.name = 'InvalidObjectReadSigningDetailsError';
  }
}

/** Signs a short-lived GET for an exact object version in the configured private bucket. */
export class S3VersionedObjectReadUrlSigner {
  constructor(
    private readonly credentialsProvider: ObjectReadCredentialsProvider,
    private readonly clientConfig: Omit<S3ClientConfig, 'credentials'>,
    private readonly bucket: string,
    private readonly responseContentType: string,
    private readonly now: () => number = Date.now,
  ) {}

  async sign(reference: VersionedObjectReference): Promise<SignedObjectReadUrl> {
    if (!this.bucket.trim() || reference.bucket !== this.bucket || !reference.key.trim() ||
        !reference.versionId.trim() || reference.versionId === 'null' ||
        !this.responseContentType.trim()) {
      throw new InvalidObjectReadSigningDetailsError();
    }

    const credentials = await this.credentialsProvider();
    const now = this.now();
    if (!Number.isFinite(now) || !credentials.accessKeyId.trim() || !credentials.secretAccessKey ||
        (credentials.sessionToken && !credentials.expiration) ||
        (credentials.expiration && (!Number.isFinite(credentials.expiration.getTime()) ||
          credentials.expiration.getTime() <= now))) {
      throw new InvalidObjectReadSigningDetailsError();
    }
    const signingTime = Math.floor(now / 1000) * 1000;
    const credentialTtl = credentials.expiration
      ? Math.floor((credentials.expiration.getTime() - signingTime) / 1000)
      : URL_TTL_SECONDS;
    const expiresIn = Math.min(URL_TTL_SECONDS, credentialTtl);
    if (expiresIn < 1) throw new InvalidObjectReadSigningDetailsError();

    const client = new S3Client({ ...this.clientConfig, credentials });
    try {
      const url = await getSignedUrl(client, new GetObjectCommand({
        Bucket: reference.bucket,
        Key: reference.key,
        VersionId: reference.versionId,
        ResponseContentType: this.responseContentType,
        ResponseContentDisposition: 'inline',
      }), { expiresIn, signingDate: new Date(signingTime) });
      return { url, expiresAt: new Date(signingTime + expiresIn * 1000).toISOString() };
    } finally {
      client.destroy();
    }
  }
}
