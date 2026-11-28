import { Module } from '@nestjs/common';
import { LocalLoginModule, ModerationModule, SellerModule } from '@repo/backend';

@Module({ imports: [LocalLoginModule, SellerModule, ModerationModule] })
export class InternalAppModule {}
