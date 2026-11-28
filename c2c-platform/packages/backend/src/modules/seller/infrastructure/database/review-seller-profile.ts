import { createHash, randomUUID } from 'node:crypto';
import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { AuthorizeSessionCommand } from '../../../identity/infrastructure/database/authorize-session-command';
import { ReadAccountEligibility } from '../../../identity/infrastructure/database/read-account-eligibility';
import { PostgresPermissionReader } from '../../../identity/infrastructure/database/postgres-permission-reader';
import { CommandConflictError, CommandJournal } from '../../../integration/infrastructure/database/command-journal';
import { InvalidSellerInputError, parseSellerReview } from '../../application/parse-seller-commands';
import { SellerCommandForbiddenError } from '../../application/seller-command.errors';
import { canReviewSellerProfile, isPendingReviewVersion } from '../../application/seller-profile-policy';

export type SellerReviewResult = {
  sellerId: string;
  profileVersion: string;
  status: 'APPROVED' | 'REJECTED';
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ReviewSellerProfile {
  constructor(private readonly uow: TypeOrmUnitOfWork, private readonly configuredOrigin: string) {}

  async execute(credential: string, origin: unknown, csrf: unknown, idempotencyKey: string,
    sellerId: string, body: unknown): Promise<SellerReviewResult> {
    const input = parseSellerReview(body);
    if (!UUID_PATTERN.test(idempotencyKey) || !UUID_PATTERN.test(sellerId)) throw new InvalidSellerInputError();
    const requestHash = createHash('sha256').update(JSON.stringify({ sellerId, ...input })).digest('hex');

    return this.uow.execute(async manager => {
      const identity = new AuthorizeSessionCommand();
      const journal = new CommandJournal();
      const reviewerId = await identity.owner(manager, credential);
      const prior = await journal.reserve(manager, reviewerId, 'seller.profile.review', idempotencyKey, requestHash);

      const ownership = await manager.query(
        'SELECT user_id FROM seller.seller_profiles WHERE id=$1', [sellerId],
      ) as Array<{ user_id: string }>;
      const subjectId = ownership[0]?.user_id;
      if (!subjectId) throw new CommandConflictError();

      if (!await new ReadAccountEligibility().lockActiveAccounts(manager, [reviewerId, subjectId])) {
        throw new SellerCommandForbiddenError();
      }

      try {
        await identity.executePrivileged(manager, credential, origin, csrf, this.configuredOrigin);
      } catch (error) {
        if ((error as { code?: string }).code === 'INVALID_SESSION') throw new SellerCommandForbiddenError();
        throw error;
      }
      const permissions = await new PostgresPermissionReader().readForAccount(manager, reviewerId);
      if (!canReviewSellerProfile(reviewerId, subjectId, permissions)) throw new SellerCommandForbiddenError();

      const profiles = await manager.query(`SELECT id,user_id,current_profile_version::text,status,version::text
        FROM seller.seller_profiles WHERE id=$1 FOR NO KEY UPDATE`, [sellerId]) as
        Array<{ id: string; user_id: string; current_profile_version: string; status: string; version: string }>;
      const profile = profiles[0];
      if (!profile || profile.user_id !== subjectId) throw new CommandConflictError();
      if (prior !== null) return prior as SellerReviewResult;
      if (!isPendingReviewVersion(profile, input.profileVersion)) {
        throw new CommandConflictError();
      }
      await manager.query(`INSERT INTO seller.seller_verifications
        (id,seller_id,profile_version,subject_user_id,reviewer_id,decision,reason)
        VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [randomUUID(),sellerId,input.profileVersion,subjectId,reviewerId,input.decision,input.reason]);
      await manager.query(`UPDATE seller.seller_profiles SET status=$2,version=version+1,
        updated_at=clock_timestamp() WHERE id=$1`, [sellerId,input.decision]);
      const [updated] = await manager.query(
        'SELECT version::text AS aggregate_version FROM seller.seller_profiles WHERE id=$1', [sellerId],
      );
      const result: SellerReviewResult = { sellerId, profileVersion: input.profileVersion, status: input.decision };
      await journal.recordReview(manager,reviewerId,sellerId,input.profileVersion,updated.aggregate_version,input.decision,input.reason);
      await journal.complete(manager,reviewerId,'seller.profile.review',idempotencyKey,sellerId,result);
      return result;
    });
  }
}
