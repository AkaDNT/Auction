import type { S3ClientConfig } from '@aws-sdk/client-s3';

import type {
  ListingMediaObjectReference,
  ListingMediaReadUrlSigner,
  SignedListingMediaVariant,
} from '../../application/read-own-listing-media';
import {
  InvalidObjectReadSigningDetailsError,
  S3VersionedObjectReadUrlSigner,
  type ObjectReadCredentialsProvider,
  type ObjectReadSigningCredentials,
} from '../../../../infrastructure/storage/s3-versioned-object-read-url-signer';

export type MediaReadSigningCredentials = ObjectReadSigningCredentials;

export type MediaReadCredentialsProvider = ObjectReadCredentialsProvider;

export class InvalidMediaReadSigningDetailsError extends Error {
  constructor() {
    super('Private media signing details are invalid or expired.');
    this.name = 'InvalidMediaReadSigningDetailsError';
  }
}

/** Signs a short-lived GET for an exact processed object version in the configured private bucket. */
export class S3VersionedMediaReadUrlSigner implements ListingMediaReadUrlSigner {
  private readonly signer: S3VersionedObjectReadUrlSigner;

  constructor(
    credentialsProvider: MediaReadCredentialsProvider,
    clientConfig: Omit<S3ClientConfig, 'credentials'>,
    processedBucket: string,
    now: () => number = Date.now,
  ) {
    this.signer = new S3VersionedObjectReadUrlSigner(
      credentialsProvider, clientConfig, processedBucket, 'image/webp', now,
    );
  }

  async sign(reference: ListingMediaObjectReference): Promise<SignedListingMediaVariant> {
    try {
      return await this.signer.sign(reference);
    } catch (error) {
      if (error instanceof InvalidObjectReadSigningDetailsError) {
        throw new InvalidMediaReadSigningDetailsError();
      }
      throw error;
    }
  }
}
