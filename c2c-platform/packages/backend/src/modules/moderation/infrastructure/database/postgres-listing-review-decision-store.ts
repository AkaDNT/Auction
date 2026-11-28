import { randomUUID } from 'node:crypto';
import type { ListingModerationTransition } from '../../../listing/application/listing-moderation-transition';
import type { EntityManager } from 'typeorm';
import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { AuthorizeSessionCommand } from '../../../identity/infrastructure/database/authorize-session-command';
import { PostgresPermissionReader } from '../../../identity/infrastructure/database/postgres-permission-reader';
import { CommandConflictError, CommandJournal } from '../../../integration/infrastructure/database/command-journal';
import {
  ListingReviewDecisionConflictError,
  ListingReviewDecisionForbiddenError,
  type DecideListingReviewInput,
  type ListingReviewDecisionResult,
  type ListingReviewDecisionStore,
} from '../../application/listing-review-decision';

export class PostgresListingReviewDecisionStore implements ListingReviewDecisionStore {
  constructor(
    private readonly uow: TypeOrmUnitOfWork,
    private readonly authorizer: AuthorizeSessionCommand,
    private readonly permissions: PostgresPermissionReader,
    private readonly configuredOrigin: string,
    private readonly bindListingTransition: (manager: EntityManager) => ListingModerationTransition,
  ) {}

  async decide(input: DecideListingReviewInput): Promise<ListingReviewDecisionResult> {
    return this.uow.execute(async manager => {
      const authorizer = this.authorizer;
      const journal = new CommandJournal();
      const reviewerId = await authorizer.owner(manager, input.credential);
      let prior: unknown | null;
      try {
        prior = await journal.reserve(manager, reviewerId, 'listing.review', input.idempotencyKey, input.requestHash);
      } catch (error) {
        if (error instanceof CommandConflictError) throw new ListingReviewDecisionConflictError();
        throw error;
      }

      await authorizer.executePrivileged(
        manager, input.credential, input.origin, input.csrfToken, this.configuredOrigin,
      );
      const permissionCodes = await this.permissions.readForAccount(manager, reviewerId);
      if (!permissionCodes.includes('listing.review')) throw new ListingReviewDecisionForbiddenError();

      const transition = this.bindListingTransition(manager);
      const listing = await transition.lock(input.listingId);
      if (!listing) throw new ListingReviewDecisionConflictError();
      if (listing.sellerUserId === reviewerId) throw new ListingReviewDecisionForbiddenError();

      if (prior !== null) return prior as ListingReviewDecisionResult;
      const status = input.command.decision;
      const nextVersion = await transition.decide(input.listingId, input.command.listingVersion, status);
      if (nextVersion === null) throw new ListingReviewDecisionConflictError();
      await manager.query(`
        INSERT INTO moderation.listing_reviews
          (id, listing_id, listing_version, subject_user_id, reviewer_id, decision, reason)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
      `, [randomUUID(), input.listingId, input.command.listingVersion, listing.sellerUserId,
        reviewerId, input.command.decision, input.command.reason]);

      const result: ListingReviewDecisionResult = {
        listingId: input.listingId,
        listingVersion: input.command.listingVersion,
        decision: input.command.decision,
        status,
        version: nextVersion,
      };
      await this.recordAuditAndOutbox(manager, input, reviewerId, nextVersion);
      await journal.complete(manager, reviewerId, 'listing.review', input.idempotencyKey,
        input.listingId, result, 'listing.listing');
      return result;
    });
  }

  private async recordAuditAndOutbox(
    manager: EntityManager,
    input: DecideListingReviewInput,
    reviewerId: string,
    aggregateVersion: string,
  ): Promise<void> {
    const payload = {
      listingId: input.listingId,
      listingVersion: input.command.listingVersion,
      decision: input.command.decision,
      testData: true,
    };
    await manager.query(`
      INSERT INTO integration.audit_logs
        (id,actor_id,action,resource_type,resource_id,reason,after_data)
      VALUES ($1,$2,'listing.reviewed','listing.listing',$3,$4,$5::jsonb)
    `, [randomUUID(), reviewerId, input.listingId, input.command.reason, JSON.stringify(payload)]);
    await manager.query(`
      INSERT INTO integration.outbox_events
        (event_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,payload)
      VALUES ($1,'listing.listing',$2,$3,'listing.reviewed.v1',1,$4::jsonb)
    `, [randomUUID(), input.listingId, aggregateVersion, JSON.stringify(payload)]);
  }
}
