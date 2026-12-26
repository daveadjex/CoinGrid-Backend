import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { WelfareService } from './welfare.service.js';

@Controller('welfare')
@UseGuards(AuthGuard('jwt'))
export class WelfareController {
  constructor(private readonly welfareService: WelfareService) {}

  @Post()
  create(@Req() req: any, @Body() body: any) {
    return this.welfareService.createWelfareWithTrustees(req.user.userId, body);
  }

  @Get(':id')
  details(@Param('id') id: string) {
    return this.welfareService.getWelfareDetails(id);
  }

  @Post(':id/withdraw-request')
  requestWithdrawal(@Req() req: any, @Param('id') id: string, @Body() body: any) {
    return this.welfareService.requestWithdrawal(id, req.user.userId, body);
  }

  @Post('withdrawals/:withdrawalId/sign')
  signWithdrawal(
    @Req() req: any,
    @Param('withdrawalId') withdrawalId: string,
    @Body() body: { decision: 'approved' | 'rejected' },
  ) {
    return this.welfareService.validateWithdrawalByTrustee(
      withdrawalId,
      req.user.userId,
      body.decision,
    );
  }

  @Post('verify-momo')
  verifyMomo(@Body() body: { phone: string; bankCode: 'MTN' | 'VOD' | 'ATL' }) {
    return this.welfareService.verifyMomoAccount(body.phone, body.bankCode);
  }
}
