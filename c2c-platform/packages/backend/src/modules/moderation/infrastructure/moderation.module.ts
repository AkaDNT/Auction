import { Module } from '@nestjs/common';
import { bindListingModerationTransition } from '../../listing/infrastructure/database/postgres-listing-moderation-transition';
import { DatabaseModule } from '../../../infrastructure/database/database.module';
import { TypeOrmUnitOfWork } from '../../../infrastructure/database/unit-of-work';
import { AuthorizeSessionCommand } from '../../identity/infrastructure/database/authorize-session-command';
import { PostgresPermissionReader } from '../../identity/infrastructure/database/postgres-permission-reader';
import { LocalLoginModule } from '../../identity/infrastructure/cognito/local-login.module';
import { LocalServiceAuthModule } from '../../identity/infrastructure/local-service-auth.module';
import { ReadListingReviewQueue } from '../application/read-listing-review-queue';
import { ReadListingReviewPreview } from '../application/read-listing-review-preview';
import { DecideListingReview } from '../application/decide-listing-review';
import { PostgresListingReviewQueueReader } from './database/postgres-listing-review-queue-reader';
import { PostgresListingReviewPreviewReader } from './database/postgres-listing-review-preview-reader';
import { ListingReviewQueueController } from './http/listing-review-queue.controller';
import { ListingReviewPreviewController } from './http/listing-review-preview.controller';
import { ListingReviewDecisionController } from './http/listing-review-decision.controller';
import { PostgresListingReviewDecisionStore } from './database/postgres-listing-review-decision-store';
import { SuspendListing } from '../application/suspend-listing';
import { PostgresListingSuspensionStore } from './database/postgres-listing-suspension-store';
import { ListingSuspensionController } from './http/listing-suspension.controller';
import { ListingReviewHistoryController } from './http/listing-review-history.controller';
import { ReadListingReviewHistory } from '../application/read-listing-review-history';
import { PostgresListingReviewHistoryReader } from './database/postgres-listing-review-history-reader';
import { S3VersionedObjectReadUrlSigner } from '../../../infrastructure/storage/s3-versioned-object-read-url-signer';
import { createS3VersionedObjectReadUrlSigner } from '../../../infrastructure/storage/create-s3-versioned-object-read-url-signer';

function webOrigin(): string {
  return new URL(process.env.COGNITO_REDIRECT_URI ?? '').origin;
}

@Module({
  imports: [DatabaseModule, LocalLoginModule, LocalServiceAuthModule],
  controllers: [ListingReviewQueueController, ListingReviewPreviewController,
    ListingReviewDecisionController, ListingSuspensionController, ListingReviewHistoryController],
  providers: [
    {
      provide: S3VersionedObjectReadUrlSigner,
      useFactory: () => createS3VersionedObjectReadUrlSigner(
        process.env.MEDIA_PROCESSED_BUCKET?.trim() ?? '', 'image/webp',
      ),
    },
    {
      provide: ReadListingReviewQueue,
      inject: [TypeOrmUnitOfWork],
      useFactory: (uow: TypeOrmUnitOfWork) => new ReadListingReviewQueue(
        new PostgresListingReviewQueueReader(
          uow,
          new AuthorizeSessionCommand(),
          new PostgresPermissionReader(),
          webOrigin(),
        ),
      ),
    },
    {
      provide: DecideListingReview,
      inject: [TypeOrmUnitOfWork],
      useFactory: (uow: TypeOrmUnitOfWork) => new DecideListingReview(
        new PostgresListingReviewDecisionStore(
          uow,
          new AuthorizeSessionCommand(),
          new PostgresPermissionReader(),
          webOrigin(),
          bindListingModerationTransition,
        ),
      ),
    },
    {
      provide: SuspendListing,
      inject: [TypeOrmUnitOfWork],
      useFactory: (uow: TypeOrmUnitOfWork) => new SuspendListing(
        new PostgresListingSuspensionStore(
          uow,
          new AuthorizeSessionCommand(),
          new PostgresPermissionReader(),
          webOrigin(),
          bindListingModerationTransition,
        ),
      ),
    },
    {
      provide: ReadListingReviewHistory,
      inject: [TypeOrmUnitOfWork],
      useFactory: (uow: TypeOrmUnitOfWork) => new ReadListingReviewHistory(
        new PostgresListingReviewHistoryReader(uow, new AuthorizeSessionCommand(), webOrigin()),
      ),
    },
    {
      provide: ReadListingReviewPreview,
      inject: [TypeOrmUnitOfWork, S3VersionedObjectReadUrlSigner],
      useFactory: (uow: TypeOrmUnitOfWork, signer: S3VersionedObjectReadUrlSigner) =>
        new ReadListingReviewPreview(
          new PostgresListingReviewPreviewReader(
            uow,
            new AuthorizeSessionCommand(),
            new PostgresPermissionReader(),
            webOrigin(),
          ),
          signer,
        ),
    },
  ],
})
export class ModerationModule {}
