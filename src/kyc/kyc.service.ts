import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';

@Injectable()
export class KycService {
  constructor(private readonly db: DatabaseService) {}

  // 1. SUBMIT TIER 2 GHANA CARD VERIFICATION
  async submitGhanaCardKyc(
    userId: string,
    dto: {
      ghanaCardNumber: string; // Format: GHA-XXXXXXXXX-X
      fullLegalName: string;
      selfieBase64?: string;
      cardFrontBase64?: string;
    },
  ) {
    const card = dto.ghanaCardNumber.trim().toUpperCase();
    if (!/^GHA-\d{9}-\d$/.test(card)) {
      throw new BadRequestException(
        'Enter a valid Ghana Card number (format: GHA-XXXXXXXXX-X).',
      );
    }

    const dup = await this.db.query(
      `SELECT id FROM users WHERE ghana_card_number = $1 AND id != $2`,
      [card, userId],
    );
    if (dup.rows.length > 0) {
      throw new ConflictException(
        'This Ghana Card is already linked to another CoinGrid account.',
      );
    }

    // Production hook: Call Smile ID / Dojah / Metamap NIA lookup here
    // For immediate activation once NIA check passes:
    const res = await this.db.query(
      `UPDATE users
       SET ghana_card_number = $1,
           ghana_card_verified_name = $2,
           full_name = $2,
           kyc_tier = 2,
           kyc_status = 'verified',
           kyc_submitted_at = NOW()
       WHERE id = $3
       RETURNING id, handle, kyc_tier, kyc_status, ghana_card_number, ghana_card_verified_name`,
      [card, dto.fullLegalName.trim(), userId],
    );

    return res.rows[0];
  }

  // 2. CHECK IF RESOLVED MOMO NAME MATCHES USER'S VERIFIED NAME
  async checkMomoNameMatch(userId: string, resolvedMomoName: string) {
    const uRes = await this.db.query(
      `SELECT full_name, ghana_card_verified_name, kyc_tier FROM users WHERE id = $1`,
      [userId],
    );
    const user = uRes.rows[0];
    const ownerName = (
      user?.ghana_card_verified_name ||
      user?.full_name ||
      ''
    )
      .toLowerCase()
      .trim();

    const momoLower = (resolvedMomoName || '').toLowerCase().trim();
    const ownerTokens = ownerName.split(/\s+/).filter((t: string) => t.length > 2);
    const matches =
        ownerTokens.length > 0 &&
        ownerTokens.every((token: string) => momoLower.includes(token));

    return {
      isExactOwnerMatch: matches,
      accountHolderName: resolvedMomoName,
      requiresRelationshipDeclaration: !matches,
    };
  }
}
