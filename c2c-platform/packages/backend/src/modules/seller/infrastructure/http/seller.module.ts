import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../../../infrastructure/database/database.module';
import { TypeOrmUnitOfWork } from '../../../../infrastructure/database/unit-of-work';
import { createListingUnitOfWork } from '../../../../infrastructure/database/create-listing-unit-of-work';
import { LocalLoginModule } from '../../../identity/infrastructure/cognito/local-login.module';
import { LocalServiceAuthModule } from '../../../identity/infrastructure/local-service-auth.module';
import { ReadOwnSellerProfile } from '../database/read-own-seller-profile';
import { ReviewSellerProfile } from '../database/review-seller-profile';
import { SubmitSellerProfile } from '../database/submit-seller-profile';
import { CreateListingDraft } from '../../../listing/application/create-listing-draft';
import { ListOwnListings } from '../../../listing/application/list-own-listings';
import { EditListingDraft } from '../../../listing/application/edit-listing-draft';
import { SetListingMedia } from '../../../listing/application/set-listing-media';
import { ReserveListingUpload } from '../../../listing/application/reserve-listing-upload';
import { ReadOwnListingMedia } from '../../../listing/application/read-own-listing-media';
import { ReadOwnListingUploadStatuses } from '../../../listing/application/read-own-listing-upload-statuses';
import { CancelListingUpload } from '../../../listing/application/cancel-listing-upload';
import { SubmitListingForReview } from '../../../listing/application/submit-listing-for-review';
import { S3UploadCapabilitySigner } from '../../../listing/infrastructure/storage/s3-upload-capability-signer';
import { createS3UploadCapabilitySigner } from '../../../listing/infrastructure/storage/create-s3-upload-capability-signer';
import { S3VersionedMediaReadUrlSigner } from '../../../listing/infrastructure/storage/s3-versioned-media-read-url-signer';
import { createS3VersionedMediaReadUrlSigner } from '../../../listing/infrastructure/storage/create-s3-versioned-media-read-url-signer';
import { InternalSellerController } from './internal-seller.controller';

function webOrigin():string { return new URL(process.env.COGNITO_REDIRECT_URI??'').origin; }

@Module({
  imports:[DatabaseModule,LocalLoginModule,LocalServiceAuthModule],
  controllers:[InternalSellerController],
  providers:[
    {provide:ReadOwnSellerProfile,inject:[TypeOrmUnitOfWork],useFactory:(uow:TypeOrmUnitOfWork)=>new ReadOwnSellerProfile(uow)},
    {provide:SubmitSellerProfile,inject:[TypeOrmUnitOfWork],useFactory:(uow:TypeOrmUnitOfWork)=>new SubmitSellerProfile(uow,webOrigin())},
    {provide:ReviewSellerProfile,inject:[TypeOrmUnitOfWork],useFactory:(uow:TypeOrmUnitOfWork)=>new ReviewSellerProfile(uow,webOrigin())},
    {provide:CreateListingDraft,inject:[TypeOrmUnitOfWork],useFactory:(uow:TypeOrmUnitOfWork)=>
      new CreateListingDraft(createListingUnitOfWork(uow),webOrigin())},
    {provide:ListOwnListings,inject:[TypeOrmUnitOfWork],useFactory:(uow:TypeOrmUnitOfWork)=>
      new ListOwnListings(createListingUnitOfWork(uow))},
    {provide:EditListingDraft,inject:[TypeOrmUnitOfWork],useFactory:(uow:TypeOrmUnitOfWork)=>
      new EditListingDraft(createListingUnitOfWork(uow),webOrigin())},
    {provide:SubmitListingForReview,inject:[TypeOrmUnitOfWork],useFactory:(uow:TypeOrmUnitOfWork)=>
      new SubmitListingForReview(createListingUnitOfWork(uow),webOrigin())},
    {provide:SetListingMedia,inject:[TypeOrmUnitOfWork],useFactory:(uow:TypeOrmUnitOfWork)=>
      new SetListingMedia(createListingUnitOfWork(uow),webOrigin())},
    {provide:S3UploadCapabilitySigner,useFactory:()=>createS3UploadCapabilitySigner()},
    {provide:ReserveListingUpload,inject:[TypeOrmUnitOfWork,S3UploadCapabilitySigner],
      useFactory:(uow:TypeOrmUnitOfWork,signer:S3UploadCapabilitySigner)=>
        new ReserveListingUpload(createListingUnitOfWork(uow),signer,webOrigin(),
          process.env.LISTING_QUARANTINE_BUCKET??'')},
    {provide:S3VersionedMediaReadUrlSigner,useFactory:()=>createS3VersionedMediaReadUrlSigner()},
    {provide:ReadOwnListingMedia,inject:[TypeOrmUnitOfWork,S3VersionedMediaReadUrlSigner],
      useFactory:(uow:TypeOrmUnitOfWork,signer:S3VersionedMediaReadUrlSigner)=>
        new ReadOwnListingMedia(createListingUnitOfWork(uow),signer)},
    {provide:ReadOwnListingUploadStatuses,inject:[TypeOrmUnitOfWork],
      useFactory:(uow:TypeOrmUnitOfWork)=>new ReadOwnListingUploadStatuses(createListingUnitOfWork(uow))},
    {provide:CancelListingUpload,inject:[TypeOrmUnitOfWork],
      useFactory:(uow:TypeOrmUnitOfWork)=>new CancelListingUpload(createListingUnitOfWork(uow),webOrigin())},
  ],
})
export class SellerModule {}
