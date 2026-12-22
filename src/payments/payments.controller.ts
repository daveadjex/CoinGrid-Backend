import {
  Body,
  Controller,
  Headers,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { PaymentsService } from './payments.service.js';

@Controller('payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  @UseGuards(AuthGuard('jwt'))
  @Post('charge-momo')
  chargeMomo(@Req() req: any, @Body() body: any) {
    return this.paymentsService.chargeMomo(req.user.userId, {
      ...body,
      email: req.user.email,
    });
  }

  @UseGuards(AuthGuard('jwt'))
  @Post('send-momo')
  sendMomo(@Body() body: any) {
    return this.paymentsService.sendToMomo(body);
  }

  @UseGuards(AuthGuard('jwt'))
  @Post('vend-bill')
  vendBill(@Req() req: any, @Body() body: any) {
    return this.paymentsService.vendUtilityOrAirtime(req.user.userId, body);
  }

  @Post('webhook')
  webhook(
    @Req() req: any,
    @Headers('x-paystack-signature') signature: string,
  ) {
    const raw =
      typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    return this.paymentsService.handleWebhook(raw, signature);
  }
}
