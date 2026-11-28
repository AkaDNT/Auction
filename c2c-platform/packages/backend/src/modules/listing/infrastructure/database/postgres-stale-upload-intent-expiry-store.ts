import type { DataSource } from 'typeorm';

import type {
  StaleUploadIntentCandidate,
  StaleUploadIntentExpiryStore,
} from '../../application/expire-stale-upload-intents';

export class PostgresStaleUploadIntentExpiryStore implements StaleUploadIntentExpiryStore {
  constructor(private readonly dataSource: DataSource) {}

  async findDueBatch(limit: number, afterIntentId: string | null): Promise<StaleUploadIntentCandidate[]> {
    const rows = await this.dataSource.query(`SELECT id AS "intentId",quarantine_bucket AS bucket,
        quarantine_key AS key,state FROM (
        SELECT id,quarantine_bucket,quarantine_key,state,reconciliation_until
        FROM listing.media_upload_intents
        WHERE state IN ('RESERVED','RECONCILIATION_PENDING')
          AND reconciliation_until <= clock_timestamp()
          AND ($2::uuid IS NULL OR id > $2::uuid)
        ORDER BY id
        LIMIT $1
      ) AS due`, [limit, afterIntentId]) as StaleUploadIntentCandidate[];
    return rows;
  }

  async expireIfStillDue(intentId: string): Promise<boolean> {
    const rows = await this.dataSource.query(`WITH claim AS (
        SELECT id FROM listing.media_upload_intents
        WHERE id=$1 AND state IN ('RESERVED','RECONCILIATION_PENDING')
          AND reconciliation_until <= clock_timestamp()
        FOR NO KEY UPDATE SKIP LOCKED
      )
      UPDATE listing.media_upload_intents AS intent
      SET state='EXPIRED',updated_at=clock_timestamp()
      FROM claim WHERE intent.id=claim.id
      RETURNING intent.id`, [intentId]) as Array<{ id: string }>;
    return rows.length === 1;
  }

  async markReconciliationPendingIfStillDue(intentId: string): Promise<boolean> {
    const rows = await this.dataSource.query(`WITH claim AS (
        SELECT id FROM listing.media_upload_intents
        WHERE id=$1 AND state='RESERVED'
          AND reconciliation_until <= clock_timestamp()
        FOR NO KEY UPDATE SKIP LOCKED
      )
      UPDATE listing.media_upload_intents AS intent
      SET state='RECONCILIATION_PENDING',updated_at=clock_timestamp()
      FROM claim WHERE intent.id=claim.id
      RETURNING intent.id`, [intentId]) as Array<{ id: string }>;
    return rows.length === 1;
  }
}
