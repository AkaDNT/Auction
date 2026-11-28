import { DynamicModule, Module } from '@nestjs/common';
import {
  DatabaseModule,
  ListingMediaProcessingModule,
  ListingMediaUploadReceiptModule,
  type ListingMediaProcessingWorkerOptions,
} from '@repo/backend';

@Module({})
export class AppModule {
  static register(options: ListingMediaProcessingWorkerOptions): DynamicModule {
    return {
      module: AppModule,
      imports: [
        DatabaseModule,
        ListingMediaProcessingModule.register(options),
        ListingMediaUploadReceiptModule.register({
          enabled: options.enabled,
          region: options.region,
          quarantineBucket: options.quarantineBucket,
          receiptQueueUrl: options.receiptQueueUrl,
        }),
      ],
    };
  }
}
