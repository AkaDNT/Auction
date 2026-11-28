import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { PostgresCancelledUploadCleanupStore } from './postgres-cancelled-upload-cleanup-store';

describe('PostgresCancelledUploadCleanupStore', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;

  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
  });
  afterAll(async () => { if (dispose) await dispose(); });

  it('claims only after the reconciliation window, fences completion by lease, and is idempotent', async () => {
    const tooEarly = await seedCancelledIntent(db, true);
    const eligible = await seedCancelledIntent(db, false);
    const store = new PostgresCancelledUploadCleanupStore(db, 'private-quarantine');

    const claimed = await store.claimNext();
    expect(claimed).toMatchObject({
      intentId: eligible.intentId,
      bucket: 'private-quarantine',
      key: eligible.key,
    });
    expect(claimed).not.toBeNull();
    expect(await store.claimNext()).toBeNull();
    expect(await store.markCompleted(eligible.intentId, '00000000-0000-4000-8000-000000000000')).toBe(false);
    expect(await store.markCompleted(eligible.intentId, claimed!.leaseOwner)).toBe(true);
    expect(await store.markCompleted(eligible.intentId, claimed!.leaseOwner)).toBe(false);
    expect(await store.claimNext()).toBeNull();
    expect(await db.query(`SELECT orphan_cleanup_completed_at,cleanup_lease_owner FROM listing.media_upload_intents
      WHERE id=$1`, [tooEarly.intentId])).toEqual([{ orphan_cleanup_completed_at: null, cleanup_lease_owner: null }]);
  });

  it('reclaims an expired lease with a new fence and rejects completion by the old owner', async () => {
    const eligible = await seedCancelledIntent(db, false);
    const store = new PostgresCancelledUploadCleanupStore(db, 'private-quarantine');
    const first = await store.claimNext();
    expect(first?.intentId).toBe(eligible.intentId);
    await db.query(`UPDATE listing.media_upload_intents
      SET cleanup_lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`, [eligible.intentId]);

    const reclaimed = await store.claimNext();
    expect(reclaimed?.intentId).toBe(eligible.intentId);
    expect(reclaimed?.leaseOwner).not.toBe(first?.leaseOwner);
    expect(await store.markCompleted(eligible.intentId, first!.leaseOwner)).toBe(false);
    expect(await store.markCompleted(eligible.intentId, reclaimed!.leaseOwner)).toBe(true);
  });
});

async function seedCancelledIntent(db: DataSource, reconciliationPending: boolean): Promise<{
  intentId: string; key: string;
}> {
  const ownerId = randomUUID();
  const sellerId = randomUUID();
  const listingId = randomUUID();
  const manifestId = randomUUID();
  const intentId = randomUUID();
  const key = `quarantine/${ownerId}/${listingId}/${intentId}`;
  await db.transaction(async manager => {
    await manager.query('INSERT INTO identity.users(id) VALUES($1)', [ownerId]);
    await manager.query(`INSERT INTO seller.seller_profiles(id,user_id,current_profile_version,status)
      VALUES($1,$2,1,'APPROVED')`, [sellerId, ownerId]);
    await manager.query(`INSERT INTO seller.seller_profile_versions(seller_id,version,fake_display_name,fake_description)
      VALUES($1,1,'Fixture seller','Fixture seller description')`, [sellerId]);
    await manager.query(`INSERT INTO listing.listings(id,seller_id,seller_user_id,current_version,status)
      VALUES($1,$2,$3,1,'DRAFT')`, [listingId, sellerId, ownerId]);
    await manager.query(`INSERT INTO listing.listing_versions
      (listing_id,version,title,description,category_code,condition_code)
      VALUES($1,1,'Fixture listing','Fixture listing description','electronics','used-good')`, [listingId]);
    await manager.query(`INSERT INTO listing.media_manifests(id,listing_id,listing_version,owner_user_id)
      VALUES($1,$2,1,$3)`, [manifestId, listingId, ownerId]);
    await manager.query(`INSERT INTO listing.media_upload_intents
      (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
       quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,
       created_at,expires_at,cancelled_at)
      VALUES($1,$2,$3,1,$4,1,'private-quarantine',$5,1,'image/png',$6,'CANCELLED',
       CASE WHEN $7 THEN clock_timestamp()-interval '16 minutes' ELSE clock_timestamp()-interval '26 hours' END,
       CASE WHEN $7 THEN clock_timestamp()-interval '1 minute' ELSE clock_timestamp()-interval '25 hours 45 minutes' END,
       clock_timestamp())`, [intentId, ownerId, listingId, manifestId, key, 'a'.repeat(64), reconciliationPending]);
  });
  return { intentId, key };
}
