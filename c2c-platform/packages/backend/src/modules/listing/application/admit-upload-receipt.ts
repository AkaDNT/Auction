import type { TrustedS3UploadReceipt } from './parse-s3-upload-receipt';

export type UploadReceiptCandidate = {
  intentId: string;
  ownerUserId: string;
  listingId: string;
  bucket: string;
  key: string;
  expectedBytes: number;
  expectedSha256: string;
  expiresAt: string;
  reconciliationUntil: string;
  state: string;
  sourceVersionId: string | null;
  sourceSha256: string | null;
};

export type UploadObjectVerification = 'VERIFIED' | 'MISSING' | 'MISMATCH';
export type UploadReceiptAdmissionResult = 'ADMITTED' | 'DUPLICATE' | 'PENDING' | 'REJECTED' | 'EXPIRED' | 'IGNORED';

export interface UploadReceiptCandidateReader {
  findCandidate(bucket: string, key: string): Promise<UploadReceiptCandidate | null>;
}

export interface UploadReceiptVerifier {
  verify(input: { bucket: string; key: string; versionId: string; expectedBytes: number; expectedSha256: string }):
    Promise<{ status: UploadObjectVerification; actualBytes?: number }>;
}

export interface UploadReceiptRecorder {
  record(input: {
    candidate: UploadReceiptCandidate;
    receipt: TrustedS3UploadReceipt;
    verification: UploadObjectVerification;
    actualBytes?: number;
  }): Promise<UploadReceiptAdmissionResult>;
}

export class AdmitUploadReceipt {
  constructor(
    private readonly candidates: UploadReceiptCandidateReader,
    private readonly verifier: UploadReceiptVerifier,
    private readonly recorder: UploadReceiptRecorder,
  ) {}

  async execute(receipt: TrustedS3UploadReceipt): Promise<UploadReceiptAdmissionResult> {
    const candidate = await this.candidates.findCandidate(receipt.bucket, receipt.key);
    if (!candidate) return 'IGNORED';

    const eventTime = Date.parse(receipt.eventTime);
    if (!Number.isFinite(eventTime)) return 'REJECTED';

    const verification = await this.verifier.verify({
      bucket: candidate.bucket,
      key: candidate.key,
      versionId: receipt.versionId,
      expectedBytes: candidate.expectedBytes,
      expectedSha256: candidate.expectedSha256,
    });

    return this.recorder.record({
      candidate,
      receipt,
      verification: verification.status,
      actualBytes: verification.actualBytes,
    });
  }
}
