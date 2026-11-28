import { Controller, Get } from '@nestjs/common';
import { DatabaseReadinessService } from '@repo/backend';

@Controller()
export class ReadinessController {
  constructor(private readonly databaseReadiness: DatabaseReadinessService) {}

  @Get('/readyz')
  async readyz(): Promise<{ status: 'ready' }> {
    await this.databaseReadiness.assertReady();
    return { status: 'ready' };
  }
}
