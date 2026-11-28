import type { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';

import type {
  ListingMediaProcessingFinalization,
  ListingMediaProcessingFinalizer,
  ListingMediaFinalizationResult,
} from '../../application/finalize-listing-media-processing';

export class PostgresMediaProcessingJobFinalizer implements ListingMediaProcessingFinalizer {
  constructor(private readonly dataSource: DataSource) {}

  async finalize(input: ListingMediaProcessingFinalization): Promise<ListingMediaFinalizationResult> {
    try {
      return await this.dataSource.transaction(async manager => {
        const [job] = await manager.query(`SELECT job.id,job.intent_id,job.asset_id,job.state,
            job.lease_owner,job.fencing_token::text AS fencing_token,
            job.lease_until > clock_timestamp() AS lease_live,
            job.processing_deadline > clock_timestamp() AS processing_open,
            intent.owner_user_id,intent.listing_id,intent.listing_version::text AS listing_version,
            intent.expected_manifest_revision::text AS expected_manifest_revision
          FROM listing.media_processing_jobs job
          JOIN listing.media_upload_intents intent ON intent.id=job.intent_id
          WHERE job.id=$1 FOR NO KEY UPDATE OF job`, [input.lease.id]) as Array<{
          id: string;
          intent_id: string;
          asset_id: string;
          state: string;
          lease_owner: string | null;
          fencing_token: string;
          lease_live: boolean;
          processing_open: boolean;
          owner_user_id: string;
          listing_id: string;
          listing_version: string;
          expected_manifest_revision: string;
        }>;
        if (!job) return 'STALE_LEASE';
        if (job.asset_id !== input.assetId) throw new Error('Media finalization asset does not match its job.');
        if (job.state === 'SUCCEEDED' && job.fencing_token === input.lease.fencingToken) {
          const [asset] = await manager.query('SELECT state FROM listing.media_assets WHERE id=$1', [job.asset_id]) as
            Array<{ state: string }>;
          if (asset?.state !== 'READY') return 'STALE_LEASE';
          const [{ attached }] = await manager.query(`SELECT EXISTS(
            SELECT 1 FROM listing.media_manifest_items WHERE asset_id=$1
          ) AS attached`, [job.asset_id]) as Array<{ attached: boolean }>;
          return attached ? 'READY_AND_ATTACHED' : 'READY_UNATTACHED';
        }
        if (job.state !== 'LEASED' || job.lease_owner !== input.lease.leaseOwner ||
            job.fencing_token !== input.lease.fencingToken || !job.lease_live || !job.processing_open) {
          return 'STALE_LEASE';
        }

        // Match the Listing writer order: listing -> current manifest -> upload intent -> asset.
        const [listing] = await manager.query(`SELECT status,current_version::text AS current_version
          FROM listing.listings WHERE id=$1 AND seller_user_id=$2 FOR NO KEY UPDATE`,
        [job.listing_id, job.owner_user_id]) as Array<{ status: string; current_version: string }>;
        const isCurrentListingVersion = listing?.current_version === job.listing_version;
        const [manifest] = isCurrentListingVersion ? await manager.query(`SELECT id,revision::text AS revision,
            state,is_current FROM listing.media_manifests
          WHERE listing_id=$1 AND listing_version=$2 AND is_current=true FOR NO KEY UPDATE`,
        [job.listing_id, job.listing_version]) as Array<{
          id: string; revision: string; state: string; is_current: boolean;
        }> : [];
        const [intent] = await manager.query(`SELECT state,processing_deadline > clock_timestamp() AS processing_open
          FROM listing.media_upload_intents WHERE id=$1 FOR NO KEY UPDATE`, [job.intent_id]) as
          Array<{ state: string; processing_open: boolean }>;
        const [asset] = await manager.query(`SELECT state FROM listing.media_assets
          WHERE id=$1 AND listing_id=$2 AND owner_user_id=$3 FOR NO KEY UPDATE`,
        [job.asset_id, job.listing_id, job.owner_user_id]) as Array<{ state: string }>;
        if (!asset || !['PENDING', 'PROCESSING'].includes(asset.state) || intent?.state !== 'ADMITTED' ||
            !intent.processing_open) return 'STALE_LEASE';

        await manager.query(`UPDATE listing.media_assets SET state='READY',detected_content_type=$2,
          width=$3,height=$4,processor_version=$5,updated_at=clock_timestamp()
          WHERE id=$1`, [job.asset_id, input.detectedContentType, input.width, input.height, input.processorVersion]);
        for (const variant of input.variants) {
          await manager.query(`INSERT INTO listing.media_asset_variants
            (id,asset_id,variant,object_bucket,object_key,object_version_id,sha256,size_bytes,width,height)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [
            randomUUID(), job.asset_id, variant.name === 'thumbnail' ? 'THUMBNAIL' : 'DETAIL',
            variant.bucket, variant.key, variant.versionId, variant.sha256, variant.sizeBytes,
            variant.width, variant.height,
          ]);
        }

        let attached = false;
        if (listing && ['DRAFT', 'REJECTED'].includes(listing.status) && manifest?.state === 'DRAFT' &&
            manifest.is_current && manifest.revision === job.expected_manifest_revision) {
          const [capacity] = await manager.query(`SELECT
            (SELECT count(*)::int FROM listing.media_manifest_items WHERE manifest_id=$1) AS selected_count,
            (SELECT count(*)::int FROM listing.media_upload_intents other
             LEFT JOIN listing.media_assets other_asset ON other_asset.upload_intent_id=other.id
             WHERE other.manifest_id=$1 AND other.id<>$2 AND (
               (other.state IN ('RESERVED','RECONCILIATION_PENDING')
                  AND other.reconciliation_until > clock_timestamp()) OR
               (other.state='ADMITTED' AND other.processing_deadline > clock_timestamp()
                  AND other_asset.state IN ('PENDING','PROCESSING'))
             )) AS reservation_count,
            (SELECT COALESCE(max(position),-1)::int FROM listing.media_manifest_items WHERE manifest_id=$1)
              AS last_position`, [manifest.id, job.intent_id]) as Array<{
            selected_count: number; reservation_count: number; last_position: number;
          }>;
          const nextPosition = Number(capacity?.last_position ?? -1) + 1;
          if (Number(capacity?.selected_count ?? 0) + Number(capacity?.reservation_count ?? 0) < 8 &&
              nextPosition >= 0 && nextPosition <= 7) {
            const nextRevision = (BigInt(manifest.revision) + 1n).toString();
            if (BigInt(nextRevision) <= 9_223_372_036_854_775_807n) {
              await manager.query('UPDATE listing.media_manifests SET revision=$2 WHERE id=$1',
                [manifest.id, nextRevision]);
              await manager.query(`INSERT INTO listing.media_manifest_items
                (id,manifest_id,listing_id,listing_version,owner_user_id,asset_id,position)
                VALUES($1,$2,$3,$4,$5,$6,$7)`, [
                randomUUID(), manifest.id, job.listing_id, job.listing_version, job.owner_user_id,
                job.asset_id, nextPosition,
              ]);
              attached = true;
            }
          }
        }

        const [completion] = await manager.query(`WITH completed AS (
          UPDATE listing.media_processing_jobs SET state='SUCCEEDED',lease_owner=NULL,lease_until=NULL,
            updated_at=clock_timestamp()
          WHERE id=$1 AND state='LEASED' AND lease_owner=$2 AND fencing_token=$3::bigint
            AND lease_until > clock_timestamp() AND processing_deadline > clock_timestamp()
          RETURNING id
        ) SELECT count(*)::int AS count FROM completed`,
        [input.lease.id, input.lease.leaseOwner, input.lease.fencingToken]) as Array<{ count: number }>;
        if (completion?.count !== 1) throw new StaleMediaProcessingLeaseError();
        return attached ? 'READY_AND_ATTACHED' : 'READY_UNATTACHED';
      });
    } catch (error) {
      if (error instanceof StaleMediaProcessingLeaseError) return 'STALE_LEASE';
      throw error;
    }
  }
}

class StaleMediaProcessingLeaseError extends Error {}
