import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { SusuService } from './susu.service.js';

@Controller('susu')
@UseGuards(AuthGuard('jwt'))
export class SusuController {
  constructor(private readonly susuService: SusuService) {}

  @Get('public')
  listPublic() {
    return this.susuService.listPublicCircles();
  }

  @Post()
  create(@Req() req: any, @Body() body: any) {
    return this.susuService.createCircle(req.user.userId, body);
  }

  @Post(':id/invite')
  invite(@Req() req: any, @Param('id') id: string, @Body() body: { handle: string }) {
    return this.susuService.addMemberByHandleOrCode(id, req.user.userId, body.handle);
  }

  @Patch(':id/rules')
  updateRules(@Req() req: any, @Param('id') id: string, @Body() body: any) {
    return this.susuService.updateRulesByMaster(id, req.user.userId, body);
  }

  @Post(':id/release-turn')
  releaseTurn(@Req() req: any, @Param('id') id: string) {
    return this.susuService.releaseTurnPayout(id, req.user.userId);
  }

  @Post(':id/early-withdraw')
  earlyWithdraw(
    @Req() req: any,
    @Param('id') id: string,
    @Body() body: { amountMinor: number },
  ) {
    return this.susuService.emergencyEarlyWithdraw(id, req.user.userId, body.amountMinor);
  }

  @Patch(':id/status')
  changeStatus(
    @Req() req: any,
    @Param('id') id: string,
    @Body() body: { status: 'closed' | 'active' | 'deleted' },
  ) {
    return this.susuService.setCircleStatus(id, req.user.userId, body.status);
  }
}
