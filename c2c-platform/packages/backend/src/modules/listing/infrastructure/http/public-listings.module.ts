import { Module } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { DatabaseModule } from '../../../../infrastructure/database/database.module';
import {
  PUBLIC_LISTING_READ_CLOCK,
  PUBLIC_LISTING_READ_PORT,
  ReadPublicListingCollection,
  ReadPublicListingDetail,
  type PublicListingReadClock,
  type PublicListingReadPort,
} from '../../application/public-listing-read';
import { PostgresPublicListingReader } from '../database/postgres-public-listing-reader';
import { SystemPublicListingReadClock } from '../time/system-public-listing-read-clock';
import { PublicListingsController } from './public-listings.controller';

@Module({
  imports: [DatabaseModule],
  controllers: [PublicListingsController],
  providers: [
    {
      provide: PUBLIC_LISTING_READ_PORT,
      inject: [DataSource],
      useFactory: (dataSource: DataSource): PublicListingReadPort =>
        new PostgresPublicListingReader(dataSource),
    },
    {
      provide: PUBLIC_LISTING_READ_CLOCK,
      useClass: SystemPublicListingReadClock,
    },
    {
      provide: ReadPublicListingDetail,
      inject: [PUBLIC_LISTING_READ_PORT, PUBLIC_LISTING_READ_CLOCK],
      useFactory: (reader: PublicListingReadPort, clock: PublicListingReadClock) =>
        new ReadPublicListingDetail(reader, clock),
    },
    {
      provide: ReadPublicListingCollection,
      inject: [PUBLIC_LISTING_READ_PORT, PUBLIC_LISTING_READ_CLOCK],
      useFactory: (reader: PublicListingReadPort, clock: PublicListingReadClock) =>
        new ReadPublicListingCollection(reader, clock),
    },
  ],
})
export class PublicListingsModule {}
