import type { DataSource } from 'typeorm';

import type {
  ClaimedListingMediaCleanup,
  ListingMediaCleanupStore,
  ListingMediaObjectIdentity,
} from '../../application/cleanup-listing-media-assets';

type AssetRow = {
  id: string;
  source_bucket: string;
  source_key: string;
  source_version_id: string;
};

export class PostgresListingMediaCleanupStore implements ListingMediaCleanupStore {
  constructor(private readonly dataSource: DataSource) {}

  claimNext(): Promise<ClaimedListingMediaCleanup | null> {
    return this.dataSource.transaction(async manager => {
      const [existing] = await manager.query(`SELECT id,source_bucket,source_key,source_version_id
        FROM listing.media_assets WHERE state='DELETING'
        ORDER BY deletion_started_at,id FOR NO KEY UPDATE SKIP LOCKED LIMIT 1`) as AssetRow[];
      if (existing) return this.readInventory(manager, existing);

      const excluded: string[] = [];
      while (true) {
        const [candidate] = await manager.query(`SELECT id,source_bucket,source_key,source_version_id
          FROM listing.media_assets
          WHERE state IN ('READY','REJECTED')
            AND created_at <= clock_timestamp() - interval '24 hours'
            AND NOT (id=ANY($1::uuid[]))
          ORDER BY created_at,id FOR NO KEY UPDATE SKIP LOCKED LIMIT 1`, [excluded]) as AssetRow[];
        if (!candidate) return null;

        // This separate statement gets a fresh READ COMMITTED snapshot after the asset lock.
        // All manifest writers take FOR SHARE on this asset and therefore serialize with the tombstone.
        const [eligible] = await manager.query(`SELECT
            NOT EXISTS (SELECT 1 FROM listing.media_manifest_items WHERE asset_id=$1) AS unreferenced,
            NOT EXISTS (SELECT 1 FROM listing.media_processing_jobs
              WHERE asset_id=$1 AND state IN ('PENDING','LEASED')) AS no_active_job,
            NOT EXISTS (SELECT 1 FROM listing.media_upload_intents
              WHERE id=(SELECT upload_intent_id FROM listing.media_assets WHERE id=$1)
                AND state IN ('RESERVED','RECONCILIATION_PENDING')) AS no_active_upload`, [candidate.id]) as
          Array<{ unreferenced: boolean; no_active_job: boolean; no_active_upload: boolean }>;
        if (!eligible?.unreferenced || !eligible.no_active_job || !eligible.no_active_upload) {
          excluded.push(candidate.id);
          continue;
        }

        const [changedRows] = await manager.query(`UPDATE listing.media_assets
          SET state='DELETING',deletion_started_at=clock_timestamp(),updated_at=clock_timestamp()
          WHERE id=$1 AND state IN ('READY','REJECTED') RETURNING id`, [candidate.id]) as
          [Array<{ id: string }>, number];
        if (changedRows.length !== 1) {
          excluded.push(candidate.id);
          continue;
        }
        return this.readInventory(manager, candidate);
      }
    });
  }

  async markDeleted(assetId: string): Promise<boolean> {
    const changed = await this.dataSource.query(`UPDATE listing.media_assets
      SET state='DELETED',deleted_at=clock_timestamp(),updated_at=clock_timestamp()
      WHERE id=$1 AND state='DELETING' RETURNING id`, [assetId]) as Array<{ id: string }>;
    if (changed.length === 1) return true;
    const [row] = await this.dataSource.query(`SELECT state FROM listing.media_assets WHERE id=$1`, [assetId]) as
      Array<{ state: string }>;
    return row?.state === 'DELETED';
  }

  private async readInventory(manager: { query: (sql: string, parameters?: unknown[]) => Promise<unknown> },
    asset: AssetRow): Promise<ClaimedListingMediaCleanup> {
    const variants = await manager.query(`SELECT object_bucket,object_key,object_version_id
      FROM listing.media_asset_variants WHERE asset_id=$1 ORDER BY variant,id`, [asset.id]) as Array<{
      object_bucket: string; object_key: string; object_version_id: string;
    }>;
    const objects: ListingMediaObjectIdentity[] = [
      { bucket: asset.source_bucket, key: asset.source_key, versionId: asset.source_version_id },
      ...variants.map(variant => ({ bucket: variant.object_bucket, key: variant.object_key,
        versionId: variant.object_version_id })),
    ];
    return { assetId: asset.id, objects };
  }
}
