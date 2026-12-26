import { Body, Controller, Post, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { WalletsService } from './wallets.service.js';

@Controller('wallets')
@UseGuards(AuthGuard('jwt'))
export class WalletsController {
  constructor(private readonly walletsService: WalletsService) {}

  @Post('request-otp')
  requestOtp(
    @Req() req: any,
    @Body() body: { phoneNumber: string; networkCode: string },
  ) {
    return this.walletsService.requestMomoOtp(req.user.userId, body);
  }

  @Post('verify-otp')
  verifyOtp(
    @Req() req: any,
    @Body() body: { phoneNumber: string; networkCode: string; otpCode: string },
  ) {
    return this.walletsService.verifyMomoOtp(req.user.userId, body);
  }
}
