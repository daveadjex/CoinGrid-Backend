import { Body, Controller, Post, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { KycService } from './kyc.service.js';

@Controller('kyc')
@UseGuards(AuthGuard('jwt'))
export class KycController {
  constructor(private readonly kycService: KycService) {}

  @Post('ghana-card')
  submitGhanaCard(@Req() req: any, @Body() body: any) {
    return this.kycService.submitGhanaCardKyc(req.user.userId, body);
  }

  @Post('check-momo-match')
  checkMomoMatch(
    @Req() req: any,
    @Body() body: { resolvedMomoName: string },
  ) {
    return this.kycService.checkMomoNameMatch(
      req.user.userId,
      body.resolvedMomoName,
    );
  }
}
