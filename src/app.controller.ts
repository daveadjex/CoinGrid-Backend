import { Controller, Get } from '@nestjs/common';

@Controller()
export class AppController {
  @Get()
  getRoot() {
    return { status: 'ok', service: 'CoinGrid API' };
  }

  @Get('health')
  healthCheck() {
    return {
      status: 'ok',
      service: 'coingrid-api',
      timestamp: new Date().toISOString(),
    };
  }
}
