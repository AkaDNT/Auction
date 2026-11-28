import { Module } from '@nestjs/common';
import { DatabaseModule, PublicListingsModule } from '@repo/backend';

import { AppController } from './app.controller';
import { ReadinessController } from './readiness.controller';

@Module({
  imports: [DatabaseModule, PublicListingsModule],
  controllers: [AppController, ReadinessController],
})
export class AppModule {}
