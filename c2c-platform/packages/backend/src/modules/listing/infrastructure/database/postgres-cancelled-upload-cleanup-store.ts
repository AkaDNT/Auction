import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import type { CancelledUploadCleanupCandidate, CancelledUploadCleanupStore } from '../../application/cleanup-cancelled-listing-uploads';

export class PostgresCancelledUploadCleanupStore implements CancelledUploadCleanupStore {
  constructor(private readonly dataSource: DataSource, private readonly quarantineBucket: string) {}

  async claimNext(): Promise<CancelledUploadCleanupCandidate | null> {
    return this.dataSource.transaction(async manager => {
      const [candidate] = await manager.query(`SELECT id,quarantine_bucket,quarantine_key
        FROM listing.media_upload_intents
        WHERE state='CANCELLED' AND reconciliation_until<=clock_timestamp()
          AND orphan_cleanup_completed_at IS NULL
          AND (cleanup_lease_until IS NULL OR cleanup_lease_until<=clock_timestamp())
          AND quarantine_bucket=$1
        ORDER BY reconciliation_until,id FOR NO KEY UPDATE SKIP LOCKED LIMIT 1`, [this.quarantineBucket]) as
        Array<{ id: string; quarantine_bucket: string; quarantine_key: string }>;
      if (!candidate) return null;
      const leaseOwner = randomUUID();
      const [rows] = await manager.query(`UPDATE listing.media_upload_intents
        SET cleanup_lease_owner=$2,cleanup_lease_until=clock_timestamp()+interval '60 seconds',
          updated_at=clock_timestamp()
        WHERE id=$1 AND state='CANCELLED' AND orphan_cleanup_completed_at IS NULL
        RETURNING cleanup_lease_until`, [candidate.id, leaseOwner]) as [Array<{ cleanup_lease_until: string }>, number];
      if (rows.length !== 1) return null;
      return { intentId: candidate.id, bucket: candidate.quarantine_bucket,
        key: candidate.quarantine_key, leaseOwner };
    });
  }

  async markCompleted(intentId: string, leaseOwner: string): Promise<boolean> {
    const [rows] = await this.dataSource.query(`UPDATE listing.media_upload_intents
      SET orphan_cleanup_completed_at=clock_timestamp(),cleanup_lease_owner=NULL,cleanup_lease_until=NULL,
        updated_at=clock_timestamp()
      WHERE id=$1 AND state='CANCELLED' AND orphan_cleanup_completed_at IS NULL
        AND cleanup_lease_owner=$2 AND cleanup_lease_until>clock_timestamp()
      RETURNING id`, [intentId, leaseOwner]) as [Array<{ id: string }>, number];
    return rows.length === 1;
  }
}
