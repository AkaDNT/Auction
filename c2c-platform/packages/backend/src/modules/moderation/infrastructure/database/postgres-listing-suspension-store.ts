import { randomUUID } from 'node:crypto';
import type { ListingModerationTransition } from '../../../listing/application/listing-moderation-transition';
import type { EntityManager } from 'typeorm';
import type { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { AuthorizeSessionCommand } from '../../../identity/infrastructure/database/authorize-session-command';
import { PostgresPermissionReader } from '../../../identity/infrastructure/database/postgres-permission-reader';
import { CommandConflictError, CommandJournal } from '../../../integration/infrastructure/database/command-journal';
import {
  ListingSuspensionConflictError,
  ListingSuspensionForbiddenError,
  type ListingSuspensionResult,
  type ListingSuspensionStore,
  type SuspendListingInput,
} from '../../application/listing-suspension';

export class PostgresListingSuspensionStore implements ListingSuspensionStore {
  constructor(
    private readonly uow: TypeOrmUnitOfWork,
    private readonly authorizer: AuthorizeSessionCommand,
    private readonly permissions: PostgresPermissionReader,
    private readonly configuredOrigin: string,
    private readonly bindListingTransition: (manager: EntityManager) => ListingModerationTransition,
  ) {}

  async suspend(input: SuspendListingInput): Promise<ListingSuspensionResult> {
    return this.uow.execute(async manager => {
      const reviewerId = await this.authorizer.owner(manager, input.credential);
      const journal = new CommandJournal();
      let prior: unknown | null;
      try {
        prior = await journal.reserve(manager, reviewerId, 'listing.suspend',
          input.idempotencyKey, input.requestHash);
      } catch (error) {
        if (error instanceof CommandConflictError) throw new ListingSuspensionConflictError();
        throw error;
      }

      await this.authorizer.executePrivileged(
        manager, input.credential, input.origin, input.csrfToken, this.configuredOrigin,
      );
      const permissions = await this.permissions.readForAccount(manager, reviewerId);
      if (!permissions.includes('listing.suspend')) throw new ListingSuspensionForbiddenError();

      const transition = this.bindListingTransition(manager);
      const listing = await transition.lock(input.listingId);
      if (!listing) throw new ListingSuspensionConflictError();
      if (prior !== null) return prior as ListingSuspensionResult;
      const nextVersion = await transition.suspend(input.listingId, listing.version);
      if (nextVersion === null) throw new ListingSuspensionConflictError();
      const result: ListingSuspensionResult = {
        listingId: input.listingId,
        status: 'SUSPENDED',
        version: nextVersion,
        auctionHandoff: 'PENDING',
      };
      const before = { status: listing.status, version: listing.version };
      const after = { status: 'SUSPENDED', version: nextVersion };


      await manager.query(`
        INSERT INTO integration.audit_logs
          (id,actor_id,action,resource_type,resource_id,reason,before_data,after_data)
        VALUES ($1,$2,'listing.suspended','listing.listing',$3,$4,$5::jsonb,$6::jsonb)
      `, [randomUUID(), reviewerId, input.listingId, input.command.reason,
        JSON.stringify(before), JSON.stringify(after)]);

      const eventPayload = {
        listingId: input.listingId,
        listingVersion: listing.contentVersion,
        status: 'SUSPENDED',
        auctionHandoff: 'REVIEW_REQUIRED',
        testData: true,
      };
      await manager.query(`
        INSERT INTO integration.outbox_events
          (event_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,payload)
        VALUES ($1,'listing.listing',$2,$3,'listing.suspended.v1',1,$4::jsonb)
      `, [randomUUID(), input.listingId, nextVersion, JSON.stringify(eventPayload)]);
      await journal.complete(manager, reviewerId, 'listing.suspend', input.idempotencyKey,
        input.listingId, result, 'listing.listing');
      return result;
    });
  }
}
