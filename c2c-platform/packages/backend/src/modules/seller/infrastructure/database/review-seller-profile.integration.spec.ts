import { randomBytes, randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { createDisposableTestDatabase } from '../../../../../test/database-test-harness';
import { runMigrationsWithAdvisoryLock } from '../../../../infrastructure/database/migration-runner';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { LocalTokenCipher } from '../../../identity/infrastructure/crypto/local-token-cipher';
import { ActivatePrivilegedSession, type PrivilegedActivation } from '../../../identity/infrastructure/database/activate-privileged-session';
import { ConsumeStepUpAttempt } from '../../../identity/infrastructure/database/consume-step-up-attempt';
import { CreateUserSession } from '../../../identity/infrastructure/database/create-user-session';
import { StoreStepUpAttempt } from '../../../identity/infrastructure/database/store-step-up-attempt';
import { SubmitSellerProfile } from './submit-seller-profile';
import { ReviewSellerProfile } from './review-seller-profile';

describe('Seller review production transaction', () => {
  let db: DataSource;
  let dispose: () => Promise<void>;
  let uow: TypeOrmUnitOfWork;
  let cipher: LocalTokenCipher;
  let submit: SubmitSellerProfile;
  let review: ReviewSellerProfile;
  const origin = 'http://localhost:3000';
  const submission = { testData: true, fakeDisplayName: 'Fixture seller', fakeDescription: 'Fixture shop description', expectedVersion: null };

  beforeAll(async () => {
    ({ dataSource: db, dispose } = await createDisposableTestDatabase());
    await runMigrationsWithAdvisoryLock(db);
    uow = new TypeOrmUnitOfWork(db);
    cipher = new LocalTokenCipher(new Map([[1, randomBytes(32)]]), 1, 'local');
    submit = new SubmitSellerProfile(uow, origin);
    review = new ReviewSellerProfile(uow, origin);
  });
  afterAll(async () => { await dispose(); });

  async function user() {
    const userId = randomUUID();
    await db.query('INSERT INTO identity.users(id,email_verified) VALUES($1,true)', [userId]);
    const csrf = randomBytes(32).toString('base64url');
    const credential = await new CreateUserSession(uow, cipher).execute(
      userId, Buffer.from('provider fixture'), new Date(Date.now() + 86_400_000), undefined, undefined, csrf,
    );
    return { userId, csrf, credential };
  }

  async function moderator(existing?: Awaited<ReturnType<typeof user>>) {
    const original = existing ?? await user();
    const provider = 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_fixture';
    const subject = randomUUID();
    await db.query('INSERT INTO identity.user_identities(id,user_id,provider,provider_subject) VALUES($1,$2,$3,$4)',
      [randomUUID(), original.userId, provider, subject]);
    await db.query("INSERT INTO identity.role_grants(user_id,role_code) VALUES($1,'MODERATOR')", [original.userId]);
    const binding = randomBytes(32).toString('base64url');
    const stored = await new StoreStepUpAttempt(uow, cipher, origin).execute(
      original.credential, origin, original.csrf, binding,
    );
    const consumed = await new ConsumeStepUpAttempt(uow).execute(stored.state, binding, original.credential);
    if (!consumed) throw new Error('Step-up fixture was not consumed.');
    const [{ authentication_time }] = await db.query(
      'SELECT floor(extract(epoch FROM clock_timestamp()))::int AS authentication_time',
    ) as Array<{ authentication_time: number }>;
    const input: PrivilegedActivation = {
      attemptId: consumed.attemptId,
      originalSessionId: consumed.sessionId,
      userId: original.userId,
      identity: { provider, subject, emailVerified: true },
      authenticationTimeSeconds: authentication_time,
      tokens: Buffer.from('verified step-up provider fixture'),
      accessExpiresAt: new Date(Date.now() + 900_000),
      refreshExpiresAt: new Date(Date.now() + 86_400_000),
    };
    const privileged = await new ActivatePrivilegedSession(uow, cipher, 'local').execute(input);
    return { userId: original.userId, ...privileged };
  }

  async function pendingSeller() {
    const actor = await user();
    const profile = await submit.execute(actor.credential, origin, actor.csrf, randomUUID(), submission);
    return { actor, profile };
  }

  it('records one approval, audit and event for concurrent retries of the same command', async () => {
    const seller = await pendingSeller();
    const actor = await moderator();
    const key = randomUUID();
    const body = { testData: true, profileVersion: '1', decision: 'APPROVED' as const, reason: 'Fixture evidence accepted' };
    const results = await Promise.all(Array.from({ length: 4 }, () =>
      review.execute(actor.credential, origin, actor.csrfToken, key, seller.profile.sellerId, body)));
    expect(results).toEqual(Array(4).fill({ sellerId: seller.profile.sellerId, profileVersion: '1', status: 'APPROVED' }));
    expect(await db.query('SELECT decision,reason,reviewer_id,subject_user_id FROM seller.seller_verifications WHERE seller_id=$1', [seller.profile.sellerId]))
      .toEqual([{ decision: 'APPROVED', reason: 'Fixture evidence accepted', reviewer_id: actor.userId, subject_user_id: seller.actor.userId }]);
    expect(await db.query("SELECT count(*)::int AS count FROM integration.audit_logs WHERE action='seller.profile.reviewed' AND resource_id=$1", [seller.profile.sellerId]))
      .toEqual([{ count: 1 }]);
    expect(await db.query("SELECT event_type,schema_version,payload FROM integration.outbox_events WHERE event_type='seller.profile.reviewed.v1' AND aggregate_id=$1", [seller.profile.sellerId]))
      .toEqual([{ event_type: 'seller.profile.reviewed.v1', schema_version: 1,
        payload: { sellerId: seller.profile.sellerId, profileVersion: '1', decision: 'APPROVED', testData: true } }]);
  });

  it('requires the current version, a privileged session and seller.review permission', async () => {
    const seller = await pendingSeller();
    const normal = await user();
    const privileged = await moderator();
    const body = { testData: true, profileVersion: '2', decision: 'REJECTED' as const, reason: 'Fixture evidence rejected' };
    await expect(review.execute(normal.credential, origin, normal.csrf, randomUUID(), seller.profile.sellerId, { ...body, profileVersion: '1' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await db.query("DELETE FROM identity.role_grants WHERE user_id=$1 AND role_code='MODERATOR'", [privileged.userId]);
    await expect(review.execute(privileged.credential, origin, privileged.csrfToken, randomUUID(), seller.profile.sellerId, { ...body, profileVersion: '1' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
    await db.query("INSERT INTO identity.role_grants(user_id,role_code) VALUES($1,'MODERATOR')", [privileged.userId]);
    await expect(review.execute(privileged.credential, origin, privileged.csrfToken, randomUUID(), seller.profile.sellerId, body))
      .rejects.toMatchObject({ code: 'COMMAND_CONFLICT' });
    expect(await db.query('SELECT count(*)::int AS count FROM seller.seller_verifications WHERE seller_id=$1', [seller.profile.sellerId]))
      .toEqual([{ count: 0 }]);
  });

  it('prevents self-review and permits only one of competing review commands', async () => {
    const seller = await pendingSeller();
    const selfReviewer = await moderator(seller.actor);
    await expect(review.execute(selfReviewer.credential, origin, selfReviewer.csrfToken, randomUUID(), seller.profile.sellerId,
      { testData: true, profileVersion: '1', decision: 'APPROVED', reason: 'Self review is forbidden' }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });

    const first = await moderator();
    const second = await moderator();
    const decisions = await Promise.allSettled([
      review.execute(first.credential, origin, first.csrfToken, randomUUID(), seller.profile.sellerId,
        { testData: true, profileVersion: '1', decision: 'APPROVED', reason: 'First concurrent review' }),
      review.execute(second.credential, origin, second.csrfToken, randomUUID(), seller.profile.sellerId,
        { testData: true, profileVersion: '1', decision: 'REJECTED', reason: 'Second concurrent review' }),
    ]);
    expect(decisions.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(decisions.filter(result => result.status === 'rejected')[0]).toMatchObject({ reason: { code: 'COMMAND_CONFLICT' } });
  });

  it('rolls the verification, status, audit and journal back when the event write fails', async () => {
    const seller = await pendingSeller();
    const actor = await moderator();
    await db.query(`CREATE FUNCTION integration.reject_review_event_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.event_type='seller.profile.reviewed.v1' THEN RAISE EXCEPTION 'fixture review outbox unavailable'; END IF; RETURN NEW; END $$`);
    await db.query(`CREATE TRIGGER reject_review_event_fixture BEFORE INSERT ON integration.outbox_events
      FOR EACH ROW EXECUTE FUNCTION integration.reject_review_event_fixture()`);
    try {
      await expect(review.execute(actor.credential, origin, actor.csrfToken, randomUUID(), seller.profile.sellerId,
        { testData: true, profileVersion: '1', decision: 'APPROVED', reason: 'Fixture evidence accepted' }))
        .rejects.toThrow('fixture review outbox unavailable');
      expect(await db.query('SELECT status FROM seller.seller_profiles WHERE id=$1', [seller.profile.sellerId]))
        .toEqual([{ status: 'PENDING_REVIEW' }]);
      expect(await db.query('SELECT count(*)::int AS count FROM seller.seller_verifications WHERE seller_id=$1', [seller.profile.sellerId]))
        .toEqual([{ count: 0 }]);
      expect(await db.query("SELECT count(*)::int AS count FROM integration.audit_logs WHERE action='seller.profile.reviewed' AND resource_id=$1", [seller.profile.sellerId]))
        .toEqual([{ count: 0 }]);
    } finally {
      await db.query('DROP TRIGGER reject_review_event_fixture ON integration.outbox_events');
      await db.query('DROP FUNCTION integration.reject_review_event_fixture()');
    }
  });
});
