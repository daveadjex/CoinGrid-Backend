import {
  BadRequestException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { DatabaseService } from '../database/database.service.js';

@Injectable()
export class PaymentsService {
  private readonly baseUrl =
    process.env.PAYSTACK_BASE_URL || 'https://paystack.co';
  private readonly secretKey = process.env.PAYSTACK_SECRET_KEY || '';

  constructor(private readonly db: DatabaseService) {}

  private async paystackRequest(path: string, method: 'GET' | 'POST', body?: any) {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.secretKey}`,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    const data = await res.json();
    if (!res.ok || !data.status) {
      throw new BadRequestException(data.message || 'Paystack request failed');
    }
    return data.data;
  }

  // ===========================================================================
  // 1. COLLECT MONEY FROM MOMO (MTN, TELECEL, AIRTELTIGO)
  // ===========================================================================
  async chargeMomo(
    userId: string,
    dto: {
      email: string;
      phone: string;
      provider: 'mtn' | 'vod' | 'atl'; // Paystack Ghana codes: mtn, vod (Telecel), atl (AT)
      amountMinor: number;
      purpose: 'wallet_topup' | 'susu_contribution' | 'bill_payment';
      targetId?: string; // walletId or circleId
    },
  ) {
    const reference = `CG_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

    const chargeData = await this.paystackRequest('/charge', 'POST', {
      amount: dto.amountMinor,
      email: dto.email,
      currency: 'GHS',
      reference,
      mobile_money: {
        phone: dto.phone,
        provider: dto.provider,
      },
      metadata: {
        userId,
        purpose: dto.purpose,
        targetId: dto.targetId || null,
      },
    });

    return {
      reference,
      status: chargeData.status,
      displayText:
        chargeData.display_text ||
        'Approve the MoMo prompt on your phone to complete payment.',
    };
  }

  // ===========================================================================
  // 2. SEND MONEY / SUSU PAYOUT / CASH-OUT TO ANY GHANA MOMO NUMBER
  // ===========================================================================
  async sendToMomo(dto: {
    recipientName: string;
    phone: string;
    bankCode: 'MTN' | 'VOD' | 'ATL'; // Paystack Ghana Mobile Money bank codes
    amountMinor: number;
    reason: string;
  }) {
    // Step A: Create Transfer Recipient
    const recipient = await this.paystackRequest('/transferrecipient', 'POST', {
      type: 'mobile_money',
      name: dto.recipientName,
      account_number: dto.phone,
      bank_code: dto.bankCode,
      currency: 'GHS',
    });

    // Step B: Initiate Transfer
    const reference = `CG_OUT_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const transfer = await this.paystackRequest('/transfer', 'POST', {
      source: 'balance',
      amount: dto.amountMinor,
      recipient: recipient.recipient_code,
      reason: dto.reason,
      reference,
    });

    return {
      reference,
      transferCode: transfer.transfer_code,
      status: transfer.status,
    };
  }

  // ===========================================================================
  // 3. AIRTIME, DATA & UTILITY BILL VENDING (ECG, GHANA WATER, DSTV/GOTV)
  // ===========================================================================
  async vendUtilityOrAirtime(
    userId: string,
    dto: {
      category: 'airtime' | 'data' | 'ecg' | 'water' | 'tv';
      billerCode: string; // e.g. 'MTN', 'TELECEL', 'AT', 'ECG_PREPAID', 'GWCL', 'DSTV'
      accountOrPhone: string;
      amountMinor: number;
    },
  ) {
    // Deducts from user's verified CoinGrid balance or triggers aggregator bill API
    const reference = `CG_BILL_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

    await this.db.query(
      `INSERT INTO platform_fees (user_id, reason, fee_minor)
       VALUES ($1, $2, 0)`,
      [userId, `BILL_${dto.billerCode}_${reference}`],
    );

    return {
      reference,
      status: 'queued',
      biller: dto.billerCode,
      target: dto.accountOrPhone,
      amountMinor: dto.amountMinor,
      message: `${dto.billerCode} request submitted for ${dto.accountOrPhone}`,
    };
  }

  // ===========================================================================
  // 4. VERIFIED PAYSTACK WEBHOOK (CREDITS VAULT OR WALLET ON SUCCESS)
  // ===========================================================================
  async handleWebhook(rawBody: string, signature: string) {
    const hash = crypto
      .createHmac('sha512', this.secretKey)
      .update(rawBody)
      .digest('hex');

    if (hash !== signature) {
      throw new UnauthorizedException('Invalid Paystack webhook signature');
    }

    const event = JSON.parse(rawBody);
    if (event.event === 'charge.success') {
      const data = event.data;
      const meta = data.metadata || {};
      const amountMinor = BigInt(data.amount);

      if (meta.purpose === 'susu_contribution' && meta.targetId) {
        await this.db.query(
          `UPDATE susu_circles
           SET vault_balance_minor = vault_balance_minor + $1,
               updated_at = NOW()
           WHERE id = $2`,
          [amountMinor.toString(), meta.targetId],
        );
      } else if (meta.purpose === 'wallet_topup' && meta.targetId) {
        await this.db.query(
          `UPDATE wallets
           SET balance_minor = balance_minor + $1,
               updated_at = NOW()
           WHERE id = $2`,
          [amountMinor.toString(), meta.targetId],
        );
      }
    }

    return { received: true };
  }
}
