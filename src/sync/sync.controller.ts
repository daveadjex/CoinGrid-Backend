// src/sync/sync.controller.ts
import { Body, Controller, Post, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import * as syncService from './sync.service.js';

@Controller('sync')
@UseGuards(AuthGuard('jwt'))
export class SyncController {
  constructor(private readonly syncService: syncService.SyncService) {}

  @Post()
  async sync(@Req() req: any, @Body() body: syncService.SyncRequestDto) {
    return this.syncService.synchronize(req.user.userId, body);
  }
}
