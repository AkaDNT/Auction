import { Module } from '@nestjs/common';
import { LocalServiceAuth } from './local-service-auth';
import { LocalServiceGuard } from './local-service.guard';

@Module({
  providers: [
    { provide: LocalServiceAuth, useFactory: () => new LocalServiceAuth(
      process.env.INTERNAL_SERVICE_CREDENTIAL, process.env.IDENTITY_MODE ?? '',
    ) },
    LocalServiceGuard,
  ],
  exports: [LocalServiceAuth, LocalServiceGuard],
})
export class LocalServiceAuthModule {}
