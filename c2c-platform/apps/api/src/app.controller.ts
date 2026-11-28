import { Controller, Get } from '@nestjs/common';

@Controller()
export class AppController {
  @Get('/livez')
  livez(): { status: 'ok' } {
    return { status: 'ok' };
  }
}
