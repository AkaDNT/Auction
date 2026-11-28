import { randomBytes, randomUUID } from 'node:crypto';
import type { DataSource, EntityManager, QueryRunner } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { createListingUnitOfWork } from '../../../../infrastructure/database/create-listing-unit-of-work';
import { CreateUserSession } from '../../../identity/infrastructure/database/create-user-session';
import { LocalTokenCipher } from '../../../identity/infrastructure/crypto/local-token-cipher';
import { CreateListingDraft } from '../../application/create-listing-draft';
import { ListOwnListings } from '../../application/list-own-listings';
import { EditListingDraft } from '../../application/edit-listing-draft';
import { ReserveListingUpload, type ListingUploadSigningDetails, type UploadCapabilitySigner } from '../../application/reserve-listing-upload';
import { SetListingMedia } from '../../application/set-listing-media';
import { ListingUploadUnavailableError } from '../../application/listing-command.errors';

describe('Create listing draft PostgreSQL integration', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  let command: CreateListingDraft;
  let reader: ListOwnListings;
  let editor: EditListingDraft;
  const origin = 'http://localhost:3000';
  const body = { title: '  Test listing 📱  ', description: `  ${'Fixture description '.repeat(2)}  `,
    categoryCode: 'electronics', conditionCode: 'used-good' };

  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
    command = new CreateListingDraft(createListingUnitOfWork(new TypeOrmUnitOfWork(db)), origin);
    reader = new ListOwnListings(createListingUnitOfWork(new TypeOrmUnitOfWork(db)));
    editor = new EditListingDraft(createListingUnitOfWork(new TypeOrmUnitOfWork(db)), origin);
  });
  afterAll(async () => { if (dispose) await dispose(); });

  async function eligibleActor() {
    const userId = randomUUID();
    const reviewerId = randomUUID();
    const sellerId = randomUUID();
    await new TypeOrmUnitOfWork(db).execute(async manager => {
      await manager.query(`INSERT INTO identity.users(id,email_verified,account_status)
        VALUES ($1,true,'ACTIVE'),($2,true,'ACTIVE')`, [userId, reviewerId]);
      await manager.query(`INSERT INTO seller.seller_profiles(id,user_id,current_profile_version,status)
        VALUES($1,$2,1,'APPROVED')`, [sellerId, userId]);
      await manager.query(`INSERT INTO seller.seller_profile_versions(seller_id,version,fake_display_name,fake_description)
        VALUES($1,1,'Fixture seller','Fixture seller description')`, [sellerId]);
      await manager.query(`INSERT INTO seller.seller_verifications(id,seller_id,profile_version,subject_user_id,reviewer_id,decision,reason)
        VALUES($1,$2,1,$3,$4,'APPROVED','Fixture approval')`, [randomUUID(), sellerId, userId, reviewerId]);
    });
    const csrf = randomBytes(32).toString('base64url');
    const credential = await new CreateUserSession(new TypeOrmUnitOfWork(db),
      new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local'))
      .execute(userId, Buffer.from('provider fixture'), new Date(Date.now() + 86400000), undefined, undefined, csrf);
    return { userId, sellerId, reviewerId, csrf, credential };
  }

  async function addReadyMedia(listingId: string, ownerId: string, position = 0): Promise<string> {
    const [{ id: manifestId }]: Array<{ id: string }> = await db.query(
      `SELECT id FROM listing.media_manifests
       WHERE listing_id=$1 AND listing_version=1 AND is_current=true`, [listingId],
    );
    const intentId = randomUUID();
    const assetId = randomUUID();
    const sha256 = 'b'.repeat(64);
    await db.query(`INSERT INTO listing.media_upload_intents
      (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
       quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,
       state,expires_at,source_version_id,source_sha256,storage_completed_at,admitted_at,processing_deadline)
      VALUES($1,$2,$3,1,$4,1,'quarantine-fixture',$5,1,'image/png',$6,'ADMITTED',
       clock_timestamp()+interval '10 minutes',$7,$6,clock_timestamp(),clock_timestamp(),clock_timestamp()+interval '1 hour')`,
    [intentId, ownerId, listingId, manifestId, `uploads/${intentId}`, sha256, `source-${intentId}`]);
    await db.query(`INSERT INTO listing.media_assets
      (id,upload_intent_id,owner_user_id,listing_id,source_bucket,source_key,source_version_id,
       source_sha256,original_bytes,detected_content_type,width,height,processor_version,state)
      VALUES($1,$2,$3,$4,'quarantine-fixture',$5,$6,$7,1,'image/png',1,1,'fixture-processor','READY')`,
    [assetId, intentId, ownerId, listingId, `uploads/${intentId}`, `source-${intentId}`, sha256]);
    await db.query(`INSERT INTO listing.media_manifest_items
      (id,manifest_id,listing_id,listing_version,owner_user_id,asset_id,position)
      VALUES($1,$2,$3,1,$4,$5,$6)`, [randomUUID(), manifestId, listingId, ownerId, assetId, position]);
    return assetId;
  }

  function uploadReserver(signer: UploadCapabilitySigner): ReserveListingUpload {
    return new ReserveListingUpload(createListingUnitOfWork(new TypeOrmUnitOfWork(db)), signer, origin,
      'quarantine-fixture');
  }

  function mediaSetter(): SetListingMedia {
    return new SetListingMedia(createListingUnitOfWork(new TypeOrmUnitOfWork(db)), origin);
  }

  const uploadCommand = {
    expectedVersion: '1', expectedManifestRevision: '1', sizeBytes: 4096,
    contentType: 'image/png', sha256: 'c'.repeat(64),
  } as const;

  function testCapabilitySigner(onSign?: (details: ListingUploadSigningDetails) => Promise<void>): UploadCapabilitySigner {
    return {
      async sign(details) {
        await onSign?.(details);
        return {
          url: `https://upload.fixture.invalid/${encodeURIComponent(details.key)}`,
          method: 'PUT',
          headers: { 'content-type': details.contentType, 'x-amz-checksum-sha256': details.sha256 },
          expiresAt: new Date(Math.min(Date.now() + 300_000, Date.parse(details.expiresAt))).toISOString(),
        };
      },
    };
  }

  it('creates exactly one owned DRAFT and immutable version 1; concurrent same-key retry replays', async () => {
    const actor = await eligibleActor();
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 4 }, () =>
      command.execute(actor.credential, origin, actor.csrf, key, body)));
    expect(new Set(results.map(result => result.listingId)).size).toBe(1);
    expect(results[0]).toEqual({ listingId: expect.any(String), status: 'DRAFT', version: '1' });
    expect(await db.query(`SELECT l.seller_id,l.seller_user_id,l.current_version::text,l.status,
        v.title,v.description,v.category_code,v.condition_code
      FROM listing.listings l JOIN listing.listing_versions v
        ON v.listing_id=l.id AND v.version=l.current_version WHERE l.id=$1`, [results[0].listingId]))
      .toEqual([{ seller_id: actor.sellerId, seller_user_id: actor.userId, current_version: '1', status: 'DRAFT',
        title: 'Test listing 📱', description: 'Fixture description Fixture description',
        category_code: 'electronics', condition_code: 'used-good' }]);
    expect(await db.query(`SELECT count(*)::int AS count FROM integration.command_idempotency
      WHERE actor_id=$1 AND operation='listing.create' AND idempotency_key=$2 AND completed_at IS NOT NULL`,
    [actor.userId, key])).toEqual([{ count: 1 }]);
    expect(await db.query(`SELECT listing_version::text AS listing_version, revision::text AS revision,
        state, is_current
      FROM listing.media_manifests WHERE listing_id=$1 ORDER BY listing_version`, [results[0].listingId]))
      .toEqual([{ listing_version: '1', revision: '1', state: 'DRAFT', is_current: true }]);
  });

  it('rejects a different payload for the same key and an invalid CSRF without creating a listing', async () => {
    const actor = await eligibleActor();
    const key = randomUUID();
    await command.execute(actor.credential, origin, actor.csrf, key, body);
    await expect(command.execute(actor.credential, origin, actor.csrf, key,
      { ...body, title: 'Different title' })).rejects.toMatchObject({ code: 'COMMAND_CONFLICT' });
    await expect(command.execute(actor.credential, origin, randomBytes(32).toString('base64url'), randomUUID(), body))
      .rejects.toMatchObject({ code: 'INVALID_SESSION_CSRF' });
    expect(await db.query('SELECT count(*)::int AS count FROM listing.listings WHERE seller_user_id=$1', [actor.userId]))
      .toEqual([{ count: 1 }]);
  });

  it('does not replay a create after current seller eligibility is revoked', async () => {
    const actor = await eligibleActor();
    const key = randomUUID();
    const created = await command.execute(actor.credential, origin, actor.csrf, key, body);
    await db.query("UPDATE seller.seller_profiles SET status='SUSPENDED' WHERE id=$1", [actor.sellerId]);
    await expect(command.execute(actor.credential, origin, actor.csrf, key, body))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await db.query('SELECT count(*)::int AS count FROM listing.listings WHERE seller_user_id=$1', [actor.userId]))
      .toEqual([{ count: 1 }]);
    expect(await db.query('SELECT id FROM listing.listings WHERE id=$1', [created.listingId])).toHaveLength(1);
  });

  it('rejects a disabled or unknown catalog value and rolls back the idempotency reservation', async () => {
    const actor = await eligibleActor();
    await db.query("INSERT INTO listing.categories(code,label,enabled) VALUES('disabled-category','Disabled',false)");
    const key = randomUUID();
    await expect(command.execute(actor.credential, origin, actor.csrf, key,
      { ...body, categoryCode: 'disabled-category' })).rejects.toMatchObject({ code: 'INVALID_LISTING_INPUT' });
    expect(await db.query('SELECT count(*)::int AS count FROM listing.listings WHERE seller_user_id=$1', [actor.userId]))
      .toEqual([{ count: 0 }]);
    expect(await db.query(`SELECT count(*)::int AS count FROM integration.command_idempotency
      WHERE actor_id=$1 AND operation='listing.create' AND idempotency_key=$2`, [actor.userId, key]))
      .toEqual([{ count: 0 }]);
  });

  it('rolls back the listing row and idempotency reservation if content version persistence fails', async () => {
    const actor = await eligibleActor();
    const key = randomUUID();
    await db.query(`CREATE FUNCTION listing.reject_version_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture version storage unavailable'; END $$`);
    await db.query(`CREATE TRIGGER reject_version_fixture BEFORE INSERT ON listing.listing_versions
      FOR EACH ROW EXECUTE FUNCTION listing.reject_version_fixture()`);
    try {
      await expect(command.execute(actor.credential, origin, actor.csrf, key, body))
        .rejects.toThrow('fixture version storage unavailable');
      expect(await db.query('SELECT count(*)::int AS count FROM listing.listings WHERE seller_user_id=$1', [actor.userId]))
        .toEqual([{ count: 0 }]);
      expect(await db.query(`SELECT count(*)::int AS count FROM integration.command_idempotency
        WHERE actor_id=$1 AND operation='listing.create' AND idempotency_key=$2`, [actor.userId, key]))
        .toEqual([{ count: 0 }]);
    } finally {
      await db.query('DROP TRIGGER reject_version_fixture ON listing.listing_versions');
      await db.query('DROP FUNCTION listing.reject_version_fixture()');
    }
  });

  it('waits for a seller status writer and rejects creation after suspension commits', async () => {
    const actor = await eligibleActor();
    const writer: QueryRunner = db.createQueryRunner();
    await writer.connect();
    await writer.startTransaction('READ COMMITTED');
    try {
      const [{ pid: writerPid }]: Array<{ pid: number }> = await writer.query('SELECT pg_backend_pid() AS pid');
      await writer.query("UPDATE seller.seller_profiles SET status='SUSPENDED' WHERE id=$1", [actor.sellerId]);
      const result = command.execute(actor.credential, origin, actor.csrf, randomUUID(), body);
      await waitUntilBlockedBy(writerPid, 'seller.seller_profiles');
      await writer.commitTransaction();
      await expect(result).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(await db.query('SELECT count(*)::int AS count FROM listing.listings WHERE seller_user_id=$1', [actor.userId]))
        .toEqual([{ count: 0 }]);
    } finally {
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      await writer.release();
    }
  }, 20000);

  it('lists only the active caller’s own drafts across stable keyset pages, even after seller suspension', async () => {
    const owner = await eligibleActor();
    const other = await eligibleActor();
    const ids = [] as string[];
    for (let index = 0; index < 3; index++) {
      const result = await command.execute(owner.credential, origin, owner.csrf, randomUUID(),
        { ...body, title: `Listing ${index + 1}` });
      ids.push(result.listingId);
    }
    await db.query('UPDATE listing.listings SET updated_at=$2 WHERE id=ANY($1::uuid[])',
      [ids, '2999-01-01T00:00:00.123456Z']);
    const otherListing = await command.execute(other.credential, origin, other.csrf, randomUUID(), body);
    await db.query("UPDATE seller.seller_profiles SET status='SUSPENDED' WHERE id=$1", [owner.sellerId]);

    const first = await reader.execute(owner.userId, 2);
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await reader.execute(owner.userId, 2, first.nextCursor);
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    const ownerIds = [...first.items, ...second.items].map(item => item.listingId);
    expect(new Set(ownerIds)).toEqual(new Set(ids));
    expect(ownerIds).toEqual([...ids].sort((left, right) => right.localeCompare(left)));
    expect(ownerIds).not.toContain(otherListing.listingId);
    expect(first.items.every(item => item.version === '1' && item.currentContentVersion === '1')).toBe(true);
    await expect(reader.execute(owner.userId, 51)).rejects.toMatchObject({ code: 'INVALID_LISTING_INPUT' });
    await db.query("UPDATE identity.users SET account_status='SUSPENDED' WHERE id=$1", [owner.userId]);
    await expect(reader.execute(owner.userId)).rejects.toMatchObject({ code: 'INVALID_SESSION' });
  });

  it('returns an edited REJECTED listing to DRAFT while preserving prior content versions', async () => {
    for (const status of ['DRAFT', 'REJECTED'] as const) {
      const actor = await eligibleActor();
      const created = await command.execute(actor.credential, origin, actor.csrf, randomUUID(), body);
      await db.query('UPDATE listing.listings SET status=$2 WHERE id=$1', [created.listingId, status]);
      const result = await editor.execute(actor.credential, origin, actor.csrf, randomUUID(), created.listingId, {
        ...body, expectedVersion: '1', title: `Updated ${status} listing`, conditionCode: 'used-fair',
      });
      expect(result).toEqual({ listingId: created.listingId, status: 'DRAFT',
        version: '2', currentContentVersion: '2' });
      expect(await db.query('SELECT status,version::text,current_version::text FROM listing.listings WHERE id=$1',
        [created.listingId])).toEqual([{ status: 'DRAFT', version: '2', current_version: '2' }]);
      expect(await db.query(`SELECT version::text,title,condition_code FROM listing.listing_versions
        WHERE listing_id=$1 ORDER BY version`, [created.listingId])).toEqual([
        { version: '1', title: 'Test listing 📱', condition_code: 'used-good' },
        { version: '2', title: `Updated ${status} listing`, condition_code: 'used-fair' },
      ]);
    }
  });

  it('copies selected READY assets to the new content version and supersedes the prior draft manifest', async () => {
    const actor = await eligibleActor();
    const created = await command.execute(actor.credential, origin, actor.csrf, randomUUID(), body);
    const assetId = await addReadyMedia(created.listingId, actor.userId);

    await editor.execute(actor.credential, origin, actor.csrf, randomUUID(), created.listingId, {
      ...body, expectedVersion: '1', expectedManifestRevision: '1', title: 'Updated listing with media',
    });

    expect(await db.query(`SELECT listing_version::text AS listing_version, revision::text AS revision,
        state, is_current
      FROM listing.media_manifests WHERE listing_id=$1 ORDER BY listing_version`, [created.listingId]))
      .toEqual([
        { listing_version: '1', revision: '1', state: 'SUPERSEDED', is_current: false },
        { listing_version: '2', revision: '1', state: 'DRAFT', is_current: true },
      ]);
    expect(await db.query(`SELECT m.listing_version::text AS listing_version, i.position, i.asset_id
      FROM listing.media_manifests m JOIN listing.media_manifest_items i ON i.manifest_id=m.id
      WHERE m.listing_id=$1 ORDER BY m.listing_version`, [created.listingId])).toEqual([
      { listing_version: '1', position: 0, asset_id: assetId },
      { listing_version: '2', position: 0, asset_id: assetId },
    ]);
  });

  it('requires the current manifest revision when editing a listing that already has selected media', async () => {
    const actor = await eligibleActor();
    const created = await command.execute(actor.credential, origin, actor.csrf, randomUUID(), body);
    await addReadyMedia(created.listingId, actor.userId);
    const input = { ...body, expectedVersion: '1', title: 'Edit with stale media manifest' };

    await expect(editor.execute(actor.credential, origin, actor.csrf, randomUUID(), created.listingId, input))
      .rejects.toMatchObject({ code: 'COMMAND_CONFLICT' });
    await expect(editor.execute(actor.credential, origin, actor.csrf, randomUUID(), created.listingId,
      { ...input, expectedManifestRevision: '2' }))
      .rejects.toMatchObject({ code: 'COMMAND_CONFLICT' });
    expect(await db.query('SELECT count(*)::int AS count FROM listing.listing_versions WHERE listing_id=$1',
      [created.listingId])).toEqual([{ count: 1 }]);
  });

  it('does not create an editable upload manifest on a rejected submitted version before a content edit', async () => {
    const actor = await eligibleActor();
    const listing = await command.execute(actor.credential, origin, actor.csrf, randomUUID(), body);
    await addReadyMedia(listing.listingId, actor.userId);
    const [manifest] = await db.query(`SELECT id,revision::text FROM listing.media_manifests
      WHERE listing_id=$1 AND listing_version=1 AND is_current=true`, [listing.listingId]) as
      Array<{ id: string; revision: string }>;
    await db.query(`UPDATE listing.media_manifests
      SET state='SUBMITTED',submitted_at=clock_timestamp() WHERE id=$1`, [manifest!.id]);
    await db.query(`INSERT INTO moderation.listing_reviews
      (id,listing_id,listing_version,subject_user_id,reviewer_id,decision,reason)
      VALUES($1,$2,1,$3,$4,'REJECTED','Fixture rejection')`,
    [randomUUID(), listing.listingId, actor.userId, actor.reviewerId]);
    await db.query(`UPDATE listing.listings SET status='REJECTED' WHERE id=$1`, [listing.listingId]);

    const sign = jest.fn(async () => ({ url: 'https://upload.fixture.invalid/token', method: 'PUT' as const,
      headers: {}, expiresAt: new Date(Date.now() + 300_000).toISOString() }));
    await expect(uploadReserver({ sign }).execute(actor.credential, origin, actor.csrf, randomUUID(), listing.listingId,
      { ...uploadCommand, expectedVersion: '1', expectedManifestRevision: manifest!.revision }))
      .rejects.toMatchObject({ code: 'COMMAND_CONFLICT' });

    expect(await db.query(`SELECT id,revision::text,state,is_current FROM listing.media_manifests
      WHERE listing_id=$1 ORDER BY listing_version`, [listing.listingId]))
      .toEqual([{ id: manifest!.id, revision: manifest!.revision, state: 'SUBMITTED', is_current: true }]);
    expect(await db.query('SELECT count(*)::int AS count FROM listing.media_upload_intents WHERE listing_id=$1',
      [listing.listingId])).toEqual([{ count: 1 }]);
    expect(sign).not.toHaveBeenCalled();
  });

  it('replaces selected READY media in requested order and increments only the manifest revision', async () => {
    const actor = await eligibleActor();
    const created = await command.execute(actor.credential, origin, actor.csrf, randomUUID(), body);
    const first = await addReadyMedia(created.listingId, actor.userId, 0);
    const second = await addReadyMedia(created.listingId, actor.userId, 1);
    await db.query(`UPDATE listing.media_manifests SET revision=3
      WHERE listing_id=$1 AND listing_version=1 AND is_current`, [created.listingId]);

    const result = await mediaSetter().execute(actor.credential, origin, actor.csrf, randomUUID(), created.listingId,
      { expectedVersion: '1', expectedManifestRevision: '3', assetIds: [second, first] });

    expect(result).toEqual({ listingId: created.listingId, version: '1', manifestRevision: '4', assetIds: [second, first] });
    expect(await db.query(`SELECT i.asset_id,i.position,m.revision::text AS revision
      FROM listing.media_manifests m JOIN listing.media_manifest_items i ON i.manifest_id=m.id
      WHERE m.listing_id=$1 AND m.is_current ORDER BY i.position`, [created.listingId])).toEqual([
      { asset_id: second, position: 0, revision: '4' },
      { asset_id: first, position: 1, revision: '4' },
    ]);
    expect(await db.query('SELECT version::text FROM listing.listings WHERE id=$1', [created.listingId]))
      .toEqual([{ version: '1' }]);
  });

  it('keeps a no-op revision stable and rejects stale, cross-owner, and non-READY assets', async () => {
    const owner = await eligibleActor();
    const other = await eligibleActor();
    const listing = await command.execute(owner.credential, origin, owner.csrf, randomUUID(), body);
    const otherListing = await command.execute(other.credential, origin, other.csrf, randomUUID(), body);
    const selected = await addReadyMedia(listing.listingId, owner.userId);
    const foreign = await addReadyMedia(otherListing.listingId, other.userId);
    const unavailable = await addReadyMedia(listing.listingId, owner.userId, 1);
    await db.query('DELETE FROM listing.media_manifest_items WHERE asset_id=$1', [unavailable]);
    await db.query(`UPDATE listing.media_assets SET state='REJECTED',updated_at=clock_timestamp() WHERE id=$1`, [unavailable]);
    const setter = mediaSetter();
    const noOpKey = randomUUID();

    const firstNoOp = await setter.execute(owner.credential, origin, owner.csrf, noOpKey, listing.listingId,
      { expectedVersion: '1', expectedManifestRevision: '1', assetIds: [selected] });
    const replayNoOp = await setter.execute(owner.credential, origin, owner.csrf, noOpKey, listing.listingId,
      { expectedVersion: '1', expectedManifestRevision: '1', assetIds: [selected] });
    expect(firstNoOp).toEqual({ listingId: listing.listingId, version: '1', manifestRevision: '1', assetIds: [selected] });
    expect(replayNoOp).toEqual(firstNoOp);
    await expect(setter.execute(owner.credential, origin, owner.csrf, randomUUID(), listing.listingId,
      { expectedVersion: '1', expectedManifestRevision: '2', assetIds: [] }))
      .rejects.toMatchObject({ code: 'COMMAND_CONFLICT' });
    await expect(setter.execute(owner.credential, origin, owner.csrf, randomUUID(), listing.listingId,
      { expectedVersion: '1', expectedManifestRevision: '1', assetIds: [foreign] }))
      .rejects.toMatchObject({ code: 'COMMAND_CONFLICT' });
    await expect(setter.execute(owner.credential, origin, owner.csrf, randomUUID(), listing.listingId,
      { expectedVersion: '1', expectedManifestRevision: '1', assetIds: [unavailable] }))
      .rejects.toMatchObject({ code: 'COMMAND_CONFLICT' });
    expect(await db.query(`SELECT revision::text,state FROM listing.media_manifests
      WHERE listing_id=$1 AND is_current`, [listing.listingId])).toEqual([{ revision: '1', state: 'DRAFT' }]);
    expect(await db.query(`SELECT asset_id FROM listing.media_manifest_items WHERE manifest_id=(
      SELECT id FROM listing.media_manifests WHERE listing_id=$1 AND is_current)`, [listing.listingId]))
      .toEqual([{ asset_id: selected }]);
  });

  it('does not let manifest replacement consume slots already held by active reservations', async () => {
    const actor = await eligibleActor();
    const listing = await command.execute(actor.credential, origin, actor.csrf, randomUUID(), body);
    const selected = [] as string[];
    for (let position = 0; position < 7; position++) {
      selected.push(await addReadyMedia(listing.listingId, actor.userId, position));
    }
    const extra = await addReadyMedia(listing.listingId, actor.userId, 7);
    await db.query('DELETE FROM listing.media_manifest_items WHERE asset_id=$1', [extra]);
    await db.query(`UPDATE listing.media_manifests SET revision=8
      WHERE listing_id=$1 AND listing_version=1 AND is_current`, [listing.listingId]);
    const [{ id: manifestId }]: Array<{ id: string }> = await db.query(
      `SELECT id FROM listing.media_manifests WHERE listing_id=$1 AND listing_version=1 AND is_current`,
      [listing.listingId],
    );
    const intentId = randomUUID();
    await db.query(`INSERT INTO listing.media_upload_intents
      (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
       quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,expires_at)
      VALUES($1,$2,$3,1,$4,8,'slot-fixture',$5,1,'image/png',$6,'RESERVED',clock_timestamp()+interval '15 minutes')`,
    [intentId, actor.userId, listing.listingId, manifestId, `slot-reservation/${intentId}`, 'a'.repeat(64)]);

    await expect(mediaSetter().execute(actor.credential, origin, actor.csrf, randomUUID(), listing.listingId,
      { expectedVersion: '1', expectedManifestRevision: '8', assetIds: [...selected, extra] }))
      .rejects.toMatchObject({ code: 'COMMAND_CONFLICT' });
    expect(await db.query(`SELECT count(*)::int AS count FROM listing.media_manifest_items WHERE manifest_id=$1`, [manifestId]))
      .toEqual([{ count: 7 }]);
    expect(await db.query('SELECT revision::text FROM listing.media_manifests WHERE id=$1', [manifestId]))
      .toEqual([{ revision: '8' }]);
  });

  it('rejects selecting an asset after a cleanup tombstone commits while the writer waits', async () => {
    const actor = await eligibleActor();
    const listing = await command.execute(actor.credential, origin, actor.csrf, randomUUID(), body);
    const assetId = await addReadyMedia(listing.listingId, actor.userId);
    await db.query('DELETE FROM listing.media_manifest_items WHERE asset_id=$1', [assetId]);
    const cleaner = db.createQueryRunner();
    await cleaner.connect();
    await cleaner.startTransaction('READ COMMITTED');
    let selection: Promise<unknown> | undefined;
    try {
      const [{ pid: cleanerPid }]: Array<{ pid: number }> = await cleaner.query('SELECT pg_backend_pid() AS pid');
      await cleaner.query(`UPDATE listing.media_assets SET state='DELETING',deletion_started_at=clock_timestamp(),
        updated_at=clock_timestamp() WHERE id=$1`, [assetId]);
      selection = mediaSetter().execute(actor.credential, origin, actor.csrf, randomUUID(), listing.listingId,
        { expectedVersion: '1', expectedManifestRevision: '1', assetIds: [assetId] });
      void selection.catch(() => undefined);
      await waitUntilBlockedBy(cleanerPid, 'media_assets');
      await cleaner.commitTransaction();
      await expect(selection).rejects.toMatchObject({ code: 'COMMAND_CONFLICT' });
      expect(await db.query('SELECT state FROM listing.media_assets WHERE id=$1', [assetId]))
        .toEqual([{ state: 'DELETING' }]);
      expect(await db.query('SELECT count(*)::int AS count FROM listing.media_manifest_items WHERE asset_id=$1', [assetId]))
        .toEqual([{ count: 0 }]);
    } finally {
      if (cleaner.isTransactionActive) await cleaner.rollbackTransaction();
      await cleaner.release();
      await selection?.catch(() => undefined);
    }
  }, 20000);

  it('serializes concurrent manifest replacements and replays only the winning idempotent result', async () => {
    const actor = await eligibleActor();
    const listing = await command.execute(actor.credential, origin, actor.csrf, randomUUID(), body);
    const first = await addReadyMedia(listing.listingId, actor.userId, 0);
    const second = await addReadyMedia(listing.listingId, actor.userId, 1);
    await db.query(`UPDATE listing.media_manifests SET revision=3
      WHERE listing_id=$1 AND listing_version=1 AND is_current`, [listing.listingId]);
    const setter = mediaSetter();
    const attempts = [
      { key: randomUUID(), assetIds: [second] },
      { key: randomUUID(), assetIds: [first] },
    ];
    const results = await Promise.allSettled(attempts.map(({ key, assetIds }) => setter.execute(
      actor.credential, origin, actor.csrf, key, listing.listingId,
      { expectedVersion: '1', expectedManifestRevision: '3', assetIds },
    )));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect((results.find(result => result.status === 'rejected') as PromiseRejectedResult).reason)
      .toMatchObject({ code: 'COMMAND_CONFLICT' });
    const winningIndex = results.findIndex(result => result.status === 'fulfilled');
    const winning = results[winningIndex];
    if (winning?.status !== 'fulfilled') throw new Error('Expected exactly one winning manifest replacement.');
    const winnerCommand = attempts[winningIndex];
    if (!winnerCommand) throw new Error('Winning media command was not recorded.');
    await expect(setter.execute(actor.credential, origin, actor.csrf, winnerCommand.key, listing.listingId,
      { expectedVersion: '1', expectedManifestRevision: '3', assetIds: winnerCommand.assetIds }))
      .resolves.toEqual(winning.value);
    expect(await db.query(`SELECT revision::text AS revision FROM listing.media_manifests
      WHERE listing_id=$1 AND is_current`, [listing.listingId])).toEqual([{ revision: '4' }]);
    expect(await db.query(`SELECT asset_id FROM listing.media_manifest_items WHERE manifest_id=(
      SELECT id FROM listing.media_manifests WHERE listing_id=$1 AND is_current) ORDER BY position`, [listing.listingId]))
      .toEqual([{ asset_id: winnerCommand.assetIds[0] }]);
  }, 20000);

  it('commits one upload reservation before signing and reuses the same intent on idempotent retry', async () => {
    const actor = await eligibleActor();
    const created = await command.execute(actor.credential, origin, actor.csrf, randomUUID(), body);
    const observed: ListingUploadSigningDetails[] = [];
    const reserver = uploadReserver(testCapabilitySigner(async details => {
      observed.push(details);
      expect(await db.query(`SELECT state FROM listing.media_upload_intents WHERE id=$1`, [details.intentId]))
        .toEqual([{ state: 'RESERVED' }]);
    }));
    const key = randomUUID();
    const first = await reserver.execute(actor.credential, origin, actor.csrf, key, created.listingId, uploadCommand);
    const replay = await reserver.execute(actor.credential, origin, actor.csrf, key, created.listingId, uploadCommand);

    expect(replay.intentId).toBe(first.intentId);
    expect(replay.expiresAt).toBe(first.expiresAt);
    expect(first.capability?.method).toBe('PUT');
    expect(observed).toHaveLength(2);
    expect(new Set(observed.map(({ key: objectKey }) => objectKey)).size).toBe(1);
    expect(await db.query(`SELECT count(*)::int AS count FROM listing.media_upload_intents
      WHERE owner_user_id=$1 AND listing_id=$2`, [actor.userId, created.listingId])).toEqual([{ count: 1 }]);
    await expect(reserver.execute(actor.credential, origin, actor.csrf, key, created.listingId,
      { ...uploadCommand, sha256: 'd'.repeat(64) })).rejects.toMatchObject({ code: 'COMMAND_CONFLICT' });
  });

  it('serializes two requests competing for the final media slot in one manifest', async () => {
    const actor = await eligibleActor();
    const created = await command.execute(actor.credential, origin, actor.csrf, randomUUID(), body);
    const [{ id: manifestId }]: Array<{ id: string }> = await db.query(
      `SELECT id FROM listing.media_manifests WHERE listing_id=$1 AND listing_version=1 AND is_current`,
      [created.listingId],
    );
    await db.query(`INSERT INTO listing.media_upload_intents
      (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
       quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,expires_at)
      SELECT gen_random_uuid(),$1,$2,1,$3,1,'slot-fixture','slot-seed/'||n,1,'image/png',
        repeat('f',64),'RESERVED',clock_timestamp()+interval '15 minutes'
      FROM generate_series(1,7) AS n`, [actor.userId, created.listingId, manifestId]);
    const reserver = uploadReserver(testCapabilitySigner());
    const attempts = await Promise.allSettled([
      reserver.execute(actor.credential, origin, actor.csrf, randomUUID(), created.listingId, uploadCommand),
      reserver.execute(actor.credential, origin, actor.csrf, randomUUID(), created.listingId, uploadCommand),
    ]);

    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect((attempts.find(result => result.status === 'rejected') as PromiseRejectedResult).reason)
      .toMatchObject({ code: 'COMMAND_CONFLICT' });
    expect(await db.query(`SELECT count(*)::int AS count FROM listing.media_upload_intents
      WHERE manifest_id=$1 AND state='RESERVED'`, [manifestId])).toEqual([{ count: 8 }]);
  }, 20000);

  it('keeps the reservation committed when signing fails and reuses it on retry', async () => {
    const actor = await eligibleActor();
    const created = await command.execute(actor.credential, origin, actor.csrf, randomUUID(), body);
    let failNextSign = true;
    const reserver = uploadReserver({
      async sign(details) {
        if (failNextSign) {
          failNextSign = false;
          throw new Error('fixture signer unavailable');
        }
        return testCapabilitySigner().sign(details);
      },
    });
    const key = randomUUID();
    await expect(reserver.execute(actor.credential, origin, actor.csrf, key, created.listingId, uploadCommand))
      .rejects.toBeInstanceOf(ListingUploadUnavailableError);
    const [committed] = await db.query(`SELECT id FROM listing.media_upload_intents
      WHERE owner_user_id=$1 AND listing_id=$2`, [actor.userId, created.listingId]) as Array<{ id: string }>;
    expect(committed).toEqual({ id: expect.any(String) });

    const retry = await reserver.execute(actor.credential, origin, actor.csrf, key, created.listingId, uploadCommand);
    expect(retry.intentId).toBe(committed.id);
    expect(await db.query(`SELECT count(*)::int AS count FROM listing.media_upload_intents
      WHERE owner_user_id=$1 AND listing_id=$2`, [actor.userId, created.listingId])).toEqual([{ count: 1 }]);
  });

  it('serializes a sliding owner quota across two listings and accepts only the final available intent', async () => {
    const actor = await eligibleActor();
    const firstListing = await command.execute(actor.credential, origin, actor.csrf, randomUUID(), body);
    const secondListing = await command.execute(actor.credential, origin, actor.csrf, randomUUID(),
      { ...body, title: 'Second fixture listing' });
    const [{ id: manifestId }]: Array<{ id: string }> = await db.query(
      `SELECT id FROM listing.media_manifests WHERE listing_id=$1 AND listing_version=1 AND is_current`,
      [firstListing.listingId],
    );
    await db.query(`INSERT INTO listing.media_upload_intents
      (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
       quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,expires_at,cancelled_at)
      SELECT gen_random_uuid(),$1,$2,1,$3,1,'quota-fixture','quota-seed/'||n,1,'image/png',
        repeat('e',64),'CANCELLED',clock_timestamp()+interval '15 minutes',clock_timestamp()
      FROM generate_series(1,31) AS n`, [actor.userId, firstListing.listingId, manifestId]);
    const reserver = uploadReserver(testCapabilitySigner());
    const results = await Promise.allSettled([
      reserver.execute(actor.credential, origin, actor.csrf, randomUUID(), firstListing.listingId, uploadCommand),
      reserver.execute(actor.credential, origin, actor.csrf, randomUUID(), secondListing.listingId, uploadCommand),
    ]);

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect((results.find(result => result.status === 'rejected') as PromiseRejectedResult).reason)
      .toMatchObject({ code: 'LISTING_UPLOAD_QUOTA_EXCEEDED' });
    expect(await db.query(`SELECT count(*)::int AS count FROM listing.media_upload_intents
      WHERE owner_user_id=$1 AND created_at > clock_timestamp()-interval '1 hour'`, [actor.userId]))
      .toEqual([{ count: 32 }]);
  }, 20000);

  it('keeps a reconciliation-pending upload reservation in the listing slot after cutoff while storage evidence is unknown', async () => {
    const actor = await eligibleActor();
    const created = await command.execute(actor.credential, origin, actor.csrf, randomUUID(), body);
    const [{ id: manifestId }]: Array<{ id: string }> = await db.query(
      `SELECT id FROM listing.media_manifests WHERE listing_id=$1 AND listing_version=1 AND is_current`,
      [created.listingId],
    );
    await db.query(`INSERT INTO listing.media_upload_intents
      (id,owner_user_id,listing_id,listing_version,manifest_id,expected_manifest_revision,
       quarantine_bucket,quarantine_key,expected_bytes,expected_content_type,expected_sha256,state,expires_at,created_at)
      SELECT gen_random_uuid(),$1,$2,1,$3,1,'quarantine-fixture','quota-reconciliation-fixture/'||n,1,
        'image/png',repeat('f',64),'RECONCILIATION_PENDING',clock_timestamp()-interval '25 hours 1 minute',
        clock_timestamp()-interval '25 hours 10 minutes'
      FROM generate_series(1,8) AS n`, [actor.userId, created.listingId, manifestId]);

    await expect(uploadReserver(testCapabilitySigner()).execute(
      actor.credential, origin, actor.csrf, randomUUID(), created.listingId, uploadCommand,
    )).rejects.toMatchObject({ code: 'COMMAND_CONFLICT' });
  });

  it('allows one concurrent edit for an expected version and replays the winning command once', async () => {
    const actor = await eligibleActor();
    const created = await command.execute(actor.credential, origin, actor.csrf, randomUUID(), body);
    const attempts = ['First concurrent edit', 'Second concurrent edit'].map(title => ({
      key: randomUUID(), input: { ...body, expectedVersion: '1', title },
    }));
    const edits = await Promise.allSettled(attempts.map(({ key, input }) =>
      editor.execute(actor.credential, origin, actor.csrf, key, created.listingId, input)));
    expect(edits.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(edits.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect((edits.find(result => result.status === 'rejected') as PromiseRejectedResult).reason)
      .toMatchObject({ code: 'COMMAND_CONFLICT' });
    const winnerIndex = edits.findIndex(result => result.status === 'fulfilled');
    const winner = edits[winnerIndex];
    if (winner?.status !== 'fulfilled') throw new Error('Expected a winning edit.');
    const { key, input } = attempts[winnerIndex];
    await expect(editor.execute(actor.credential, origin, actor.csrf, key, created.listingId, input))
      .resolves.toEqual(winner.value);
    expect(await db.query('SELECT count(*)::int AS count FROM listing.listing_versions WHERE listing_id=$1',
      [created.listingId])).toEqual([{ count: 2 }]);
  });

  it('does not reveal another owner listing and rejects stale or non-editable states without writes', async () => {
    const owner = await eligibleActor();
    const other = await eligibleActor();
    const created = await command.execute(owner.credential, origin, owner.csrf, randomUUID(), body);
    const input = { ...body, expectedVersion: '1', title: 'Attempted edit title' };
    await expect(editor.execute(other.credential, origin, other.csrf, randomUUID(), created.listingId, input))
      .rejects.toMatchObject({ code: 'LISTING_NOT_FOUND' });
    await db.query("UPDATE listing.listings SET status='APPROVED' WHERE id=$1", [created.listingId]);
    await expect(editor.execute(owner.credential, origin, owner.csrf, randomUUID(), created.listingId, input))
      .rejects.toMatchObject({ code: 'COMMAND_CONFLICT' });
    await db.query("UPDATE listing.listings SET status='DRAFT',version=2 WHERE id=$1", [created.listingId]);
    await expect(editor.execute(owner.credential, origin, owner.csrf, randomUUID(), created.listingId, input))
      .rejects.toMatchObject({ code: 'COMMAND_CONFLICT' });
    expect(await db.query('SELECT count(*)::int AS count FROM listing.listing_versions WHERE listing_id=$1',
      [created.listingId])).toEqual([{ count: 1 }]);
  });

  it.each(['SCHEDULED', 'LIVE', 'SUSPENDED'])('rejects edits while an auction is %s', async status => {
    const actor = await eligibleActor();
    const created = await command.execute(actor.credential, origin, actor.csrf, randomUUID(), body);
    await insertAuction(db, created.listingId, actor.userId, status);
    await expect(editor.execute(actor.credential, origin, actor.csrf, randomUUID(), created.listingId,
      { ...body, expectedVersion: '1', title: 'Blocked by active auction' }))
      .rejects.toMatchObject({ code: 'COMMAND_CONFLICT' });
    expect(await db.query('SELECT count(*)::int AS count FROM listing.listing_versions WHERE listing_id=$1',
      [created.listingId])).toEqual([{ count: 1 }]);
  });

  async function insertAuction(connection: DataSource | EntityManager, listingId: string, userId: string, status: string) {
    await connection.query(`INSERT INTO auction.auctions(id,listing_id,listing_version,seller_user_id,
      starts_at,initial_ends_at,ends_at,status,starting_price,increment,current_price,
      seller_account_epoch,seller_profile_epoch)
      VALUES($1,$2,1,$3,'2026-11-18T02:00:00Z','2026-11-18T04:00:00Z','2026-11-18T04:00:00Z',
      $4,1000,1000,1000,0,0)`, [randomUUID(), listingId, userId, status]);
  }

  it('rechecks the auction slot after waiting for the auction fixture to commit', async () => {
    const actor = await eligibleActor();
    const { listingId } = await command.execute(actor.credential, origin, actor.csrf, randomUUID(), body);
    const writer = db.createQueryRunner();
    await writer.startTransaction('READ COMMITTED');
    let edit: Promise<unknown> | undefined;
    try {
      const [{ pid }] = await writer.query('SELECT pg_backend_pid() AS pid');
      await writer.query('SELECT id FROM listing.listings WHERE id=$1 FOR NO KEY UPDATE', [listingId]);
      await insertAuction(writer.manager, listingId, actor.userId, 'SCHEDULED');
      edit = editor.execute(actor.credential, origin, actor.csrf, randomUUID(), listingId,
        { ...body, expectedVersion: '1', title: 'Edit waiting for auction' });
      void edit.catch(() => undefined);
      await waitUntilBlockedBy(pid, 'listing.listings');
      await writer.commitTransaction();
      await expect(edit).rejects.toMatchObject({ code: 'COMMAND_CONFLICT' });
      expect(await db.query('SELECT version::text FROM listing.listings WHERE id=$1', [listingId]))
        .toEqual([{ version: '1' }]);
    } finally {
      if (writer.isTransactionActive) await writer.rollbackTransaction();
      await writer.release();
      await edit?.catch(() => undefined);
    }
  }, 20000);

  it('makes the waiting auction fixture reread content version and approval after edit commits', async () => {
    const actor = await eligibleActor();
    const { listingId } = await command.execute(actor.credential, origin, actor.csrf, randomUUID(), body);
    const before = [{ status: 'DRAFT', current_version: '1' }];
    const readState = 'SELECT status,current_version::text FROM listing.listings WHERE id=$1';
    expect(await db.query(readState, [listingId])).toEqual(before);
    let auction: Promise<unknown> | undefined;
    class ObservedUnitOfWork extends TypeOrmUnitOfWork {
      override execute<T>(work: (manager: EntityManager) => Promise<T>): Promise<T> {
        return super.execute(async manager => {
          const result = await work(manager);
          const [{ pid }] = await manager.query('SELECT pg_backend_pid() AS pid');
          auction = db.transaction('READ COMMITTED', async fixture => {
            const state = await fixture.query(readState + ' FOR NO KEY UPDATE', [listingId]);
            if (state[0].status === 'APPROVED' && state[0].current_version === before[0].current_version) {
              await insertAuction(fixture, listingId, actor.userId, 'SCHEDULED');
            }
            return state;
          });
          void auction.catch(() => undefined);
          await waitUntilBlockedBy(pid, 'listing.listings');
          return result;
        });
      }
    }
    const observedEditor = new EditListingDraft(createListingUnitOfWork(new ObservedUnitOfWork(db)), origin);
    try {
      await expect(observedEditor.execute(actor.credential, origin, actor.csrf, randomUUID(), listingId,
        { ...body, expectedVersion: '1', title: 'Edit commits before auction' })).resolves.toMatchObject({ version: '2' });
      expect(auction).toBeDefined();
      await expect(auction).resolves.toEqual([{ status: 'DRAFT', current_version: '2' }]);
      expect(await db.query('SELECT id FROM auction.auctions WHERE listing_id=$1', [listingId])).toEqual([]);
    } finally {
      await auction?.catch(() => undefined);
    }
  }, 20000);

  async function waitUntilBlockedBy(writerPid: number, tableName: string): Promise<void> {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const rows: Array<{ pid: number }> = await db.query(`SELECT pid FROM pg_stat_activity
        WHERE wait_event_type='Lock' AND $1=ANY(pg_blocking_pids(pid)) AND query LIKE $2`,
      [writerPid, `%${tableName}%`]);
      if (rows.length) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`Listing creation was not observed waiting on ${tableName}.`);
  }
});
