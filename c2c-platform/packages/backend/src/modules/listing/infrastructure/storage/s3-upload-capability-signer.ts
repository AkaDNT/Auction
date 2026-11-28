import { PutObjectCommand, S3Client, type S3ClientConfig } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type {
  ListingUploadSigningDetails,
  UploadCapability,
  UploadCapabilitySigner,
} from '../../application/reserve-listing-upload';

const MAX_CAPABILITY_TTL_SECONDS = 5 * 60;
const MAX_UPLOAD_BYTES = 8_388_608;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const SUPPORTED_CONTENT_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export type S3SigningCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: Date;
};

export type S3SigningCredentialsProvider = () => Promise<S3SigningCredentials>;

export class InvalidUploadSigningDetailsError extends Error {
  constructor() {
    super('Upload signing details are invalid or expired.');
    this.name = 'InvalidUploadSigningDetailsError';
  }
}

/** AWS SDK adapter that signs an immutable, server-generated quarantine object key. */
export class S3UploadCapabilitySigner implements UploadCapabilitySigner {
  constructor(
    private readonly credentialsProvider: S3SigningCredentialsProvider,
    private readonly clientConfig: Omit<S3ClientConfig, 'credentials'>,
    private readonly now: () => number = Date.now,
  ) {}

  async sign(details: ListingUploadSigningDetails): Promise<UploadCapability> {
    const reservationExpiry = Date.parse(details.expiresAt);
    if (!Number.isFinite(reservationExpiry) || !details.bucket.trim() || !details.key.trim() ||
      !Number.isSafeInteger(details.sizeBytes) ||
      details.sizeBytes < 1 || details.sizeBytes > MAX_UPLOAD_BYTES ||
      !SUPPORTED_CONTENT_TYPES.has(details.contentType) ||
      !SHA256_HEX.test(details.sha256)) {
      throw new InvalidUploadSigningDetailsError();
    }

    const credentials = await this.credentialsProvider();
    const now = this.now();
    if (!Number.isFinite(now) || reservationExpiry <= now || !credentials.accessKeyId.trim() ||
      !credentials.secretAccessKey) {
      throw new InvalidUploadSigningDetailsError();
    }

    const credentialExpiry = credentials.expiration;
    if (credentials.sessionToken && !credentialExpiry) {
      throw new InvalidUploadSigningDetailsError();
    }
    if (credentialExpiry && (!Number.isFinite(credentialExpiry.getTime()) || credentialExpiry.getTime() <= now)) {
      throw new InvalidUploadSigningDetailsError();
    }
    const credentialTtl = credentialExpiry
      ? Math.floor((credentialExpiry.getTime() - now) / 1000)
      : MAX_CAPABILITY_TTL_SECONDS;
    const expiresIn = Math.min(MAX_CAPABILITY_TTL_SECONDS,
      Math.floor((reservationExpiry - now) / 1000), credentialTtl);
    if (expiresIn < 1) throw new InvalidUploadSigningDetailsError();

    const checksum = Buffer.from(details.sha256, 'hex').toString('base64');
    const client = new S3Client({ ...this.clientConfig, credentials });
    let url: string;
    try {
      url = await getSignedUrl(client, new PutObjectCommand({
        Bucket: details.bucket,
        Key: details.key,
        ContentType: details.contentType,
        ChecksumSHA256: checksum,
        IfNoneMatch: '*',
      }), {
        expiresIn,
        signingDate: new Date(now),
        signableHeaders: new Set(['content-type', 'if-none-match']),
        unhoistableHeaders: new Set(['x-amz-checksum-sha256']),
      });
    } finally {
      client.destroy();
    }

    return {
      url,
      method: 'PUT',
      headers: {
        'content-type': details.contentType,
        'if-none-match': '*',
        'x-amz-checksum-sha256': checksum,
      },
      expiresAt: new Date(now + expiresIn * 1000).toISOString(),
    };
  }
}
