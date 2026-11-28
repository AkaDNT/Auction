import type { DataSource } from 'typeorm';

import type {
  UploadReceiptCandidate,
  UploadReceiptCandidateReader,
  UploadReceiptRecorder,
  UploadReceiptAdmissionResult,
} from '../../application/admit-upload-receipt';

type LockedIntent = {
  id: string;
  owner_user_id: string;
  listing_id: string;
  quarantine_bucket: string;
  quarantine_key: string;
  expected_bytes: string;
  expected_sha256: string;
  expires_at: string;
  reconciliation_until: string;
  state: string;
  source_version_id: string | null;
  source_sha256: string | null;
};

export class PostgresUploadReceiptRecorder implements UploadReceiptCandidateReader, UploadReceiptRecorder {
  constructor(private readonly dataSource: DataSource) {}

  async findCandidate(bucket: string, key: string): Promise<UploadReceiptCandidate | null> {
    const [row] = await this.dataSource.query(`SELECT id,owner_user_id,listing_id,quarantine_bucket,
        quarantine_key,expected_bytes::text AS expected_bytes,expected_sha256,expires_at::text AS expires_at,
        reconciliation_until::text AS reconciliation_until,state,source_version_id,source_sha256
      FROM listing.media_upload_intents WHERE quarantine_bucket=$1 AND quarantine_key=$2`, [bucket, key]) as
      Array<LockedIntent>;
    return row ? this.toCandidate(row) : null;
  }

  async record(input: {
    candidate: UploadReceiptCandidate;
    receipt: { bucket: string; key: string; versionId: string; eventTime: string };
    verification: 'VERIFIED' | 'MISSING' | 'MISMATCH';
  }): Promise<UploadReceiptAdmissionResult> {
    return this.dataSource.transaction(async manager => {
      const [intent] = await manager.query(`SELECT id,owner_user_id,listing_id,quarantine_bucket,
          quarantine_key,expected_bytes::text AS expected_bytes,expected_sha256,expires_at::text AS expires_at,
          reconciliation_until::text AS reconciliation_until,state,source_version_id,source_sha256
        FROM listing.media_upload_intents WHERE id=$1 FOR NO KEY UPDATE`, [input.candidate.intentId]) as
        Array<LockedIntent>;
      if (!intent || intent.quarantine_bucket !== input.receipt.bucket || intent.quarantine_key !== input.receipt.key) {
        return 'IGNORED';
      }

      if (intent.state === 'ADMITTED') {
        return intent.source_version_id === input.receipt.versionId &&
          intent.source_sha256?.trim() === intent.expected_sha256.trim() ? 'DUPLICATE' : 'REJECTED';
      }
      if (!['RESERVED', 'RECONCILIATION_PENDING'].includes(intent.state)) return 'IGNORED';

      const [admissionWindow] = await manager.query(`SELECT
          $2::timestamptz < expires_at AS before_upload_deadline
        FROM listing.media_upload_intents WHERE id=$1`, [intent.id, input.receipt.eventTime]) as
        Array<{ before_upload_deadline: boolean }>;
      if (admissionWindow?.before_upload_deadline !== true) {
        if (input.verification === 'MISSING') {
          await manager.query(`UPDATE listing.media_upload_intents SET state='RECONCILIATION_PENDING',
            event_received_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1`, [intent.id]);
          return 'PENDING';
        }
        await manager.query(`UPDATE listing.media_upload_intents SET state=$2,
          event_received_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1`,
        [intent.id, input.verification === 'VERIFIED' ? 'EXPIRED' : 'REJECTED']);
        return input.verification === 'VERIFIED' ? 'EXPIRED' : 'REJECTED';
      }

      if (input.verification === 'MISSING') {
        await manager.query(`UPDATE listing.media_upload_intents SET state='RECONCILIATION_PENDING',
          event_received_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1`, [intent.id]);
        return 'PENDING';
      }
      if (input.verification === 'MISMATCH') {
        await manager.query(`UPDATE listing.media_upload_intents SET state='REJECTED',
          event_received_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1`, [intent.id]);
        return 'REJECTED';
      }

      await manager.query(`WITH admission_time AS (
        SELECT GREATEST(clock_timestamp(),$3::timestamptz) AS value
      )
      UPDATE listing.media_upload_intents AS intent SET state='ADMITTED',
        source_version_id=$2,source_sha256=intent.expected_sha256,storage_completed_at=$3::timestamptz,
        event_received_at=clock_timestamp(),admitted_at=admission_time.value,
        processing_deadline=admission_time.value+interval '24 hours',updated_at=clock_timestamp()
      FROM admission_time WHERE intent.id=$1`, [intent.id, input.receipt.versionId, input.receipt.eventTime]);

      const assetId = await this.insertPendingAsset(manager, intent, input.receipt.versionId);
      await manager.query(`INSERT INTO listing.media_processing_jobs
        (id,intent_id,asset_id,source_bucket,source_key,source_version_id,source_sha256,
         storage_completed_at,processing_deadline,state)
        SELECT $1,$2,$3,$4,$5,$6,$7,storage_completed_at,processing_deadline,'PENDING'
        FROM listing.media_upload_intents WHERE id=$2`,
      [crypto.randomUUID(), intent.id, assetId, intent.quarantine_bucket, intent.quarantine_key,
        input.receipt.versionId, intent.expected_sha256.trim()]);
      return 'ADMITTED';
    });
  }

  private async insertPendingAsset(
    manager: import('typeorm').EntityManager,
    intent: LockedIntent,
    versionId: string,
  ): Promise<string> {
    const assetId = crypto.randomUUID();
    await manager.query(`INSERT INTO listing.media_assets
      (id,upload_intent_id,owner_user_id,listing_id,source_bucket,source_key,source_version_id,
       source_sha256,original_bytes,state)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'PENDING')`,
    [assetId, intent.id, intent.owner_user_id, intent.listing_id, intent.quarantine_bucket,
      intent.quarantine_key, versionId, intent.expected_sha256.trim(), Number(intent.expected_bytes)]);
    return assetId;
  }

  private toCandidate(row: LockedIntent): UploadReceiptCandidate {
    return {
      intentId: row.id,
      ownerUserId: row.owner_user_id,
      listingId: row.listing_id,
      bucket: row.quarantine_bucket,
      key: row.quarantine_key,
      expectedBytes: Number(row.expected_bytes),
      expectedSha256: row.expected_sha256.trim(),
      expiresAt: new Date(row.expires_at).toISOString(),
      reconciliationUntil: new Date(row.reconciliation_until).toISOString(),
      state: row.state,
      sourceVersionId: row.source_version_id,
      sourceSha256: row.source_sha256?.trim() ?? null,
    };
  }
}
