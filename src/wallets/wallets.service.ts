import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { DatabaseService } from '../database/database.service.js';

@Injectable()
export class WalletsService {
  constructor(private readonly db: DatabaseService) {}

  private mapNetworkToPaystackCode(networkCode: string): string {
    switch (networkCode.toUpperCase()) {
      case 'TELECEL':
        return 'VOD';
      case 'AT':
        return 'ATL';
      case 'MTN':
      default:
        return 'MTN';
    }
  }

  private normalizeGhanaPhone(phone: string): string {
    const clean = phone.replace(/\D/g, '');
    if (clean.startsWith('0') && clean.length === 10) {
      return `233${clean.substring(1)}`;
    }
    return clean;
  }

  // 1. GENERATE & SEND REAL 6-DIGIT SMS OTP VIA ARKESEL GHANA
  async requestMomoOtp(
    userId: string,
    dto: { phoneNumber: string; networkCode: string },
  ) {
    if (!/^0\d{9}$/.test(dto.phoneNumber)) {
      throw new BadRequestException('Enter a valid 10-digit Ghana mobile number.');
    }

    const otp = crypto.randomInt(100000, 999999).toString();
    const otpHash = await bcrypt.hash(otp, 10);
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes

    await this.db.query(`DELETE FROM wallet_otps WHERE user_id = $1 AND phone_number = $2`, [
      userId,
      dto.phoneNumber,
    ]);

    await this.db.query(
      `INSERT INTO wallet_otps (user_id, phone_number, network_code, otp_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [userId, dto.phoneNumber, dto.networkCode, otpHash, expiresAt.toISOString()],
    );

    const smsRes = await fetch('https://arkesel.com', {
      method: 'POST',
      headers: {
        'api-key': process.env.ARKESEL_API_KEY || '',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sender: process.env.SMS_SENDER_ID || 'CoinGrid',
        message: `Your CoinGrid MoMo verification code is ${otp}. Valid for 5 minutes.`,
        recipients: [this.normalizeGhanaPhone(dto.phoneNumber)],
      }),
    });

    if (!smsRes.ok) {
      throw new InternalServerErrorException('Failed to dispatch verification SMS.');
    }

    return { sent: true };
  }

  // 2. VERIFY OTP + RESOLVE REAL ACCOUNT HOLDER NAME VIA PAYSTACK
  async verifyMomoOtp(
    userId: string,
    dto: { phoneNumber: string; networkCode: string; otpCode: string },
  ) {
    const res = await this.db.query(
      `SELECT * FROM wallet_otps
       WHERE user_id = $1 AND phone_number = $2 AND network_code = $3
       ORDER BY created_at DESC LIMIT 1`,
      [userId, dto.phoneNumber, dto.networkCode],
    );

    const record = res.rows[0];
    if (!record) {
      throw new BadRequestException('No active OTP request found. Request a new code.');
    }

    if (new Date() > new Date(record.expires_at)) {
      throw new BadRequestException('Verification code expired. Please resend OTP.');
    }

    const valid = await bcrypt.compare(dto.otpCode, record.otp_hash);
    if (!valid) {
      throw new BadRequestException('Invalid verification code.');
    }

    await this.db.query(`DELETE FROM wallet_otps WHERE id = $1`, [record.id]);

    // Resolve registered account name on MTN / Telecel / AT via Paystack
    const bankCode = this.mapNetworkToPaystackCode(dto.networkCode);
    const resolveUrl = `https://paystack.co{encodeURIComponent(
      dto.phoneNumber,
    )}&bank_code=${bankCode}`;

    const psRes = await fetch(resolveUrl, {
      headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY || ''}` },
    });
    const psData = await psRes.json();

    if (!psRes.ok || !psData.status) {
      throw new BadRequestException(
        psData.message || 'Could not verify registered MoMo holder name.',
      );
    }

    return {
      verified: true,
      accountName: psData.data.account_name as string,
    };
  }
}
