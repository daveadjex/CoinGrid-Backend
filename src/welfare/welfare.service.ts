import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';

@Injectable()
export class WelfareService {
  constructor(private readonly db: DatabaseService) {}

  // 1. CREATE WELFARE POOL WITH 3 BOARD OF TRUSTEES (@handles)
  async createWelfareWithTrustees(
    creatorId: string,
    dto: {
      name: string;
      contributionMinor: number;
      laws: string;
      trusteeHandles: string[]; // Must be 3 distinct registered @handles
    },
  ) {
    const cleanHandles = Array.from(
      new Set(
        (dto.trusteeHandles || []).map((h) =>
          h.trim().startsWith('@') ? h.trim().toLowerCase() : `@${h.trim().toLowerCase()}`,
        ),
      ),
    );

    if (cleanHandles.length !== 3) {
      throw new BadRequestException(
        'A Welfare Pool requires exactly 3 distinct registered members as the Board of Trustees.',
      );
    }

    const client = await this.db.getClient();
    try {
      await client.query('BEGIN');

      // Resolve all 3 @handles to real CoinGrid users
      const userRows = await client.query(
        `SELECT id, handle, full_name FROM users WHERE handle = ANY($1::text[])`,
        [cleanHandles],
      );

      if (userRows.rows.length !== 3) {
        throw new NotFoundException(
          'All 3 trustees must already have a registered CoinGrid @handle.',
        );
      }

      const nextRelease = new Date();
      nextRelease.setFullYear(nextRelease.getFullYear() + 1);

      const circleRes = await client.query(
        `INSERT INTO susu_circles
         (master_user_id, name, pool_type, visibility, invite_code, contribution_minor, duration_interval, laws, next_release_at)
         VALUES ($1, $2, 'welfare', 'private', $3, $4, 'monthly', $5, $6)
         RETURNING *`,
        [
          creatorId,
          dto.name,
          'WF-' + Math.random().toString(36).substring(2, 8).toUpperCase(),
          dto.contributionMinor,
          dto.laws,
          nextRelease.toISOString(),
        ],
      );
      const circle = circleRes.rows[0];

      for (const trustee of userRows.rows) {
        await client.query(
          `INSERT INTO welfare_trustees (circle_id, user_id) VALUES ($1, $2)`,
          [circle.id, trustee.id],
        );
      }

      await client.query('COMMIT');
      return {
        circle,
        trustees: userRows.rows,
      };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  // 2. REQUEST WELFARE WITHDRAWAL (Starts as 'pending_trustees')
  async requestWithdrawal(
    circleId: string,
    requesterId: string,
    dto: {
      amountMinor: number;
      reason: string;
      recipientPhone: string;
      recipientNetwork: string;
    },
  ) {
    const cRes = await this.db.query(`SELECT * FROM susu_circles WHERE id = $1`, [circleId]);
    const circle = cRes.rows[0];
    if (!circle || circle.pool_type !== 'welfare') {
      throw new NotFoundException('Welfare pool not found');
    }

    if (BigInt(dto.amountMinor) > BigInt(circle.vault_balance_minor)) {
      throw new BadRequestException('Requested amount exceeds Welfare vault balance');
    }

    const res = await this.db.query(
      `INSERT INTO welfare_withdrawals
       (circle_id, requested_by, amount_minor, reason, recipient_phone, recipient_network)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [
        circleId,
        requesterId,
        dto.amountMinor,
        dto.reason,
        dto.recipientPhone,
        dto.recipientNetwork,
      ],
    );

    return res.rows[0];
  }

  // 3. TRUSTEE VALIDATION (Releases funds ONLY when all 3 trustees approve)
  async validateWithdrawalByTrustee(
    withdrawalId: string,
    trusteeUserId: string,
    decision: 'approved' | 'rejected',
  ) {
    const client = await this.db.getClient();
    try {
      await client.query('BEGIN');

      const wRes = await client.query(
        `SELECT * FROM welfare_withdrawals WHERE id = $1 FOR UPDATE`,
        [withdrawalId],
      );
      const withdrawal = wRes.rows[0];
      if (!withdrawal) throw new NotFoundException('Withdrawal request not found');
      if (withdrawal.status !== 'pending_trustees') {
        throw new BadRequestException('This withdrawal request is already finalized');
      }

      // Confirm user is one of the 3 Board of Trustees for this Welfare Pool
      const tRes = await client.query(
        `SELECT 1 FROM welfare_trustees WHERE circle_id = $1 AND user_id = $2`,
        [withdrawal.circle_id, trusteeUserId],
      );
      if (tRes.rows.length === 0) {
        throw new ForbiddenException('You are not on the Board of Trustees for this Welfare pool');
      }

      await client.query(
        `INSERT INTO welfare_approvals (withdrawal_id, trustee_user_id, decision)
         VALUES ($1, $2, $3)
         ON CONFLICT (withdrawal_id, trustee_user_id)
         DO UPDATE SET decision = EXCLUDED.decision, decided_at = NOW()`,
        [withdrawalId, trusteeUserId, decision],
      );

      if (decision === 'rejected') {
        await client.query(
          `UPDATE welfare_withdrawals SET status = 'rejected' WHERE id = $1`,
          [withdrawalId],
        );
        await client.query('COMMIT');
        return { status: 'rejected', approvalsCount: 0, required: 3 };
      }

      // Count how many of the 3 trustees have approved
      const countRes = await client.query(
        `SELECT COUNT(*) AS approved_count
         FROM welfare_approvals
         WHERE withdrawal_id = $1 AND decision = 'approved'`,
        [withdrawalId],
      );
      const approvedCount = Number(countRes.rows[0].approved_count);

      if (approvedCount >= 3) {
        // All 3 trustees validated! Deduct from Welfare vault & mark disbursed
        await client.query(
          `UPDATE susu_circles
           SET vault_balance_minor = vault_balance_minor - $1, updated_at = NOW()
           WHERE id = $2`,
          [withdrawal.amount_minor, withdrawal.circle_id],
        );
        await client.query(
          `UPDATE welfare_withdrawals SET status = 'approved_disbursed' WHERE id = $1`,
          [withdrawalId],
        );
      }

      await client.query('COMMIT');
      return {
        status: approvedCount >= 3 ? 'approved_disbursed' : 'pending_trustees',
        approvalsCount: approvedCount,
        required: 3,
      };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  // 4. VERIFY REAL GHANA MOMO ACCOUNT NAME VIA PAYSTACK
  async verifyMomoAccount(phone: string, bankCode: 'MTN' | 'VOD' | 'ATL') {
    const secretKey = process.env.PAYSTACK_SECRET_KEY || '';
    const url = `https://paystack.co{encodeURIComponent(phone)}&bank_code=${bankCode}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${secretKey}` },
    });
    const data = await res.json();
    if (!res.ok || !data.status) {
      throw new BadRequestException(
        data.message || 'Could not verify MoMo account name on this network',
      );
    }
    return {
      accountName: data.data.account_name,
      accountNumber: data.data.account_number,
      bankCode,
    };
  }

    async getWelfareDetails(poolId: string) {
    const cRes = await this.db.query(`SELECT * FROM susu_circles WHERE id = $1`, [poolId]);
    const pool = cRes.rows[0];
    if (!pool) throw new NotFoundException('Welfare pool not found');

    const trusteesRes = await this.db.query(
      `SELECT wt.user_id, u.full_name, u.handle
       FROM welfare_trustees wt
       JOIN users u ON u.id = wt.user_id
       WHERE wt.circle_id = $1`,
      [poolId],
    );

    const withdrawalsRes = await this.db.query(
      `SELECT w.*,
              u.full_name AS requester_name,
              (SELECT COUNT(*)::int FROM welfare_approvals wa
               WHERE wa.withdrawal_id = w.id AND wa.decision = 'approved') AS approvals_count
       FROM welfare_withdrawals w
       JOIN users u ON u.id = w.requested_by
       WHERE w.circle_id = $1
       ORDER BY w.created_at DESC`,
      [poolId],
    );

    return {
      ...pool,
      trustees: trusteesRes.rows,
      withdrawals: withdrawalsRes.rows,
    };
  }

}
