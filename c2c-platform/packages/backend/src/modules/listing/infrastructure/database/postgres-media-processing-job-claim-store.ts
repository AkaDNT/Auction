import type { DataSource } from 'typeorm';

import type {
  ClaimedMediaProcessingJob,
  MediaProcessingFailureKind,
  MediaProcessingFailureResult,
  MediaProcessingJobLease,
  MediaProcessingJobLeaseStore,
} from '../../application/claim-media-processing-job';

export class PostgresMediaProcessingJobClaimStore implements MediaProcessingJobLeaseStore {
  constructor(private readonly dataSource: DataSource) {}

  async claim(workerId: string): Promise<ClaimedMediaProcessingJob | null> {
    const rows = await this.dataSource.transaction(async manager => {
      const result = await manager.query(`
      WITH candidate AS (
        SELECT job.id,job.asset_id
        FROM listing.media_processing_jobs job
        JOIN listing.media_assets asset ON asset.id=job.asset_id
        WHERE ((job.state='PENDING' AND job.available_at <= clock_timestamp())
            OR (job.state='LEASED' AND job.lease_until <= clock_timestamp()))
          AND job.processing_deadline > clock_timestamp()
          AND job.attempts < 5
          AND asset.state IN ('PENDING','PROCESSING')
        ORDER BY job.available_at,job.id
        FOR UPDATE OF job,asset SKIP LOCKED
        LIMIT 1
      ), claimed AS (
        UPDATE listing.media_processing_jobs AS job
        SET state='LEASED', attempts=job.attempts+1, lease_owner=$1,
            lease_until=LEAST(clock_timestamp()+interval '60 seconds',job.processing_deadline),
            fencing_token=job.fencing_token+1, updated_at=clock_timestamp()
        FROM candidate
        WHERE job.id=candidate.id
        RETURNING job.id,job.intent_id,job.asset_id,job.source_bucket,job.source_key,
          job.source_version_id,job.source_sha256,
          job.attempts,job.lease_owner,
          job.lease_until::text AS lease_until,job.fencing_token::text AS fencing_token
      ), processing_asset AS (
        UPDATE listing.media_assets AS asset SET state='PROCESSING',updated_at=clock_timestamp()
        FROM claimed
        WHERE asset.id=claimed.asset_id AND asset.state IN ('PENDING','PROCESSING')
        RETURNING asset.id,asset.original_bytes AS source_bytes
      )
      SELECT candidate.id AS candidate_id,claimed.*,processing_asset.id AS processing_asset_id,
        processing_asset.source_bytes
      FROM candidate
      LEFT JOIN claimed ON claimed.id=candidate.id
      LEFT JOIN processing_asset ON processing_asset.id=candidate.asset_id
    `, [workerId]);
      const [candidate] = result as Array<{ candidate_id: string; id: string | null; processing_asset_id: string | null }>;
      if (candidate && (!candidate.id || !candidate.processing_asset_id)) {
        throw new Error('Claimed media job could not transition its asset to PROCESSING.');
      }
      return result;
    });
    const [row] = rows as Array<{
      id: string;
      intent_id: string;
      asset_id: string;
      source_bucket: string;
      source_key: string;
      source_version_id: string;
      source_sha256: string;
      source_bytes: number | string;
      attempts: number;
      lease_owner: string;
      lease_until: string;
      fencing_token: string;
    }>;
    if (!row) return null;
    const sourceBytes = Number(row.source_bytes);
    if (!Number.isSafeInteger(sourceBytes) || sourceBytes < 1 || sourceBytes > 8 * 1024 * 1024) {
      throw new Error('Claimed media job has an invalid source byte count.');
    }
    return {
      id: row.id,
      intentId: row.intent_id,
      assetId: row.asset_id,
      sourceBucket: row.source_bucket,
      sourceKey: row.source_key,
      sourceVersionId: row.source_version_id,
      sourceSha256: row.source_sha256.trim(),
      sourceBytes,
      attempts: row.attempts,
      leaseOwner: row.lease_owner,
      leaseUntil: new Date(row.lease_until).toISOString(),
      fencingToken: row.fencing_token,
    };
  }

  async renew(lease: MediaProcessingJobLease): Promise<boolean> {
    const rows = await this.dataSource.query(`WITH renewed AS (
      UPDATE listing.media_processing_jobs
      SET lease_until=LEAST(clock_timestamp()+interval '60 seconds',processing_deadline),
          updated_at=clock_timestamp()
      WHERE id=$1 AND lease_owner=$2 AND fencing_token=$3::bigint AND state='LEASED'
        AND lease_until > clock_timestamp() AND processing_deadline > clock_timestamp()
      RETURNING id
    ) SELECT EXISTS(SELECT 1 FROM renewed) AS renewed`, [lease.id, lease.leaseOwner, lease.fencingToken]) as
      Array<{ renewed: boolean }>;
    return rows[0]?.renewed === true;
  }

  async recordFailure(lease: MediaProcessingJobLease, kind: MediaProcessingFailureKind,
    retryDelaySeconds: number | null): Promise<MediaProcessingFailureResult> {
    const rows = await this.dataSource.transaction(async manager => {
      const result = await manager.query(`
      WITH locked AS (
        SELECT job.id,job.asset_id,job.attempts,job.processing_deadline
        FROM listing.media_processing_jobs job
        JOIN listing.media_assets asset ON asset.id=job.asset_id
        WHERE job.id=$1 AND job.lease_owner=$2 AND job.fencing_token=$3::bigint AND job.state='LEASED'
          AND job.lease_until > clock_timestamp() AND asset.state='PROCESSING'
        FOR UPDATE OF job,asset
      ), changed AS (
        UPDATE listing.media_processing_jobs AS job
        SET state=CASE
              WHEN $4::text IN ('INVALID_IMAGE','INTEGRITY_FAILURE') OR locked.processing_deadline <= clock_timestamp()
                OR locked.attempts >= 5 OR $5::int IS NULL THEN 'TERMINAL_FAILURE'
              ELSE 'PENDING' END,
            terminal_reason=CASE
              WHEN $4::text='INVALID_IMAGE' THEN 'INVALID_IMAGE'
              WHEN $4::text='INTEGRITY_FAILURE' THEN 'INTEGRITY_FAILURE'
              WHEN locked.processing_deadline <= clock_timestamp() THEN 'PROCESSING_DEADLINE_EXCEEDED'
              WHEN locked.attempts >= 5 THEN 'ATTEMPTS_EXHAUSTED'
              WHEN $5::int IS NULL THEN 'RETRY_POLICY_UNAVAILABLE'
              ELSE NULL END,
            available_at=CASE WHEN $4::text='RETRYABLE_PROVIDER_FAILURE'
                AND locked.processing_deadline > clock_timestamp() AND locked.attempts < 5
                AND $5::int IS NOT NULL
              THEN clock_timestamp()+($5::int * interval '1 second') ELSE job.available_at END,
            lease_owner=NULL,lease_until=NULL,updated_at=clock_timestamp()
        FROM locked
        WHERE job.id=locked.id
        RETURNING job.state,job.asset_id
      ), changed_asset AS (
        UPDATE listing.media_assets AS asset
        SET state=CASE WHEN changed.state='PENDING' THEN 'PENDING' ELSE 'REJECTED' END,
            updated_at=clock_timestamp()
        FROM changed
        WHERE asset.id=changed.asset_id AND asset.state='PROCESSING'
        RETURNING asset.id
      ) SELECT changed.state,changed_asset.id AS asset_id
        FROM changed LEFT JOIN changed_asset ON changed_asset.id=changed.asset_id
    `, [lease.id, lease.leaseOwner, lease.fencingToken, kind, retryDelaySeconds]) as
        Array<{ state: string; asset_id: string | null }>;
      if (result[0] && !result[0].asset_id) {
        throw new Error('Media failure could not transition its asset state.');
      }
      return result;
    });
    if (!rows[0]) return 'STALE_LEASE';
    return rows[0].state === 'PENDING' ? 'RETRY_SCHEDULED' : 'TERMINAL_FAILURE';
  }
}
