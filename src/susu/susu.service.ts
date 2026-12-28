import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { DatabaseService } from '../database/database.service.js';

export interface CreateCircleDto {
  name: string;
  poolType: 'susu' | 'welfare' | 'personal_vault';
  visibility: 'public' | 'private';
  contributionMinor: number;
  durationInterval: string;
  laws: string;
}

export interface UpdateCircleRulesDto {
  name?: string;
  contributionMinor?: number;
  laws?: string;
}
@Injectable()
export class SusuService {
  constructor(private readonly db: DatabaseService) {}

  private computeNextRelease(interval: string): Date {
    const d = new Date();
    const addMonthsClamped = (months: number) => {
      const targetMonth = d.getMonth() + months;
      const day = d.getDate();
      d.setDate(1);
      d.setMonth(targetMonth);
      const lastDayOfMonth = new Date(
        d.getFullYear(),
        d.getMonth() + 1,
        0,
      ).getDate();
      d.setDate(Math.min(day, lastDayOfMonth));
    };

    switch (interval) {
      case 'weekly':
        d.setDate(d.getDate() + 7);
        break;
      case '2_months':
        addMonthsClamped(2);
        break;
      case '3_months':
        addMonthsClamped(3);
        break;
      case '6_months':
        addMonthsClamped(6);
        break;
      case 'monthly':
      default:
        addMonthsClamped(1);
        break;
    }
    return d;
  }

  private async assertKycTier(
    userId: string,
    minTier: number,
    roleLabel: string,
    client?: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> },
  ) {
    const runner = client ?? this.db;
    const res = await runner.query(
      `SELECT kyc_tier FROM users WHERE id = $1`,
      [userId],
    );
    const user = res.rows[0];
    if (!user) {
      throw new NotFoundException('User not found');
    }
    const tier = Number(user.kyc_tier ?? 0);
    if (tier < minTier) {
      throw new ForbiddenException(
        `KYC Tier ${minTier} verification is required to act as a ${roleLabel}.`,
      );
    }
  }

  async createWelfareWithTrustees(
    creatorUserId: string,
    dto: {
      name: string;
      contributionMinor: number;
      laws: string;
      trusteeHandles: string[];
    },
  ) {
    const normalizedHandles = Array.from(
      new Set(
        (dto.trusteeHandles ?? []).map((h) => {
          const trimmed = h.trim().toLowerCase();
          return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
        }),
      ),
    );

    if (normalizedHandles.length !== 3) {
      throw new BadRequestException('Exactly 3 unique trustees are required');
    }

    const client = await this.db.getClient();
    try {
      await client.query('BEGIN');

      // 1. Verify creator (Susu Master) is KYC Tier >= 2
      const creatorRes = await client.query(
        `SELECT id, kyc_tier FROM users WHERE id = $1`,
        [creatorUserId],
      );
      const creator = creatorRes.rows[0];
      if (!creator) {
        throw new NotFoundException('Creator not found');
      }
      if (Number(creator.kyc_tier ?? 0) < 2) {
        throw new ForbiddenException(
          'KYC Tier 2 verification is required to create a Welfare Pool as Susu Master.',
        );
      }

      // 2. Verify all 3 trustees exist and have KYC Tier >= 2
      const trusteesRes = await client.query(
        `SELECT id, handle, kyc_tier
         FROM users
         WHERE LOWER(handle) = ANY($1::text[])`,
        [normalizedHandles],
      );

      if (trusteesRes.rows.length !== 3) {
        throw new NotFoundException(
          'One or more selected trustee @handles could not be found.',
        );
      }

      const ineligible = trusteesRes.rows.filter(
        (u) => Number(u.kyc_tier ?? 0) < 2,
      );
      if (ineligible.length > 0) {
        const handles = ineligible.map((u) => u.handle).join(', ');
        throw new ForbiddenException(
          `Trustees must complete KYC Tier 2 verification: ${handles}`,
        );
      }

      // 3. Create welfare circle + trustee rows inside the same transaction
      // INSERT INTO susu_circles ...
      // INSERT INTO welfare_trustees (circle_id, user_id) ...

      await client.query('COMMIT');
      return { trustees: trusteesRes.rows };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  // 1. CREATE SUSU / WELFARE / LOCKED VAULT (Creator becomes Susu Master)
  async createCircle(masterUserId: string, dto: CreateCircleDto) {
    if (!Number.isFinite(dto.contributionMinor) || dto.contributionMinor <= 0) {
      throw new BadRequestException('Contribution amount must be greater than zero');
    }

    if (dto.poolType !== 'personal_vault') {
      await this.assertKycTier(masterUserId, 2, 'Susu Master');
    }

    const inviteCode = 'CG-' + randomBytes(3).toString('hex').toUpperCase();
    const nextRelease = this.computeNextRelease(dto.durationInterval);

    const client = await this.db.getClient();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        `INSERT INTO susu_circles
         (master_user_id, name, pool_type, visibility, invite_code, contribution_minor, duration_interval, laws, next_release_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING *`,
        [
          masterUserId,
          dto.name.trim(),
          dto.poolType,
          dto.visibility,
          inviteCode,
          Math.trunc(dto.contributionMinor),
          dto.durationInterval,
          dto.laws,
          nextRelease.toISOString(),
        ],
      );
      const circle = res.rows[0];

      // Susu Master automatically takes Payout Slot #1
      await client.query(
        `INSERT INTO susu_members (circle_id, user_id, payout_order)
         VALUES ($1, $2, 1)`,
        [circle.id, masterUserId],
      );

      await client.query('COMMIT');
      return circle;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  // 2. INVITE BY @HANDLE OR JOIN VIA INVITE LINK/CODE
  async addMemberByHandleOrCode(
    circleId: string,
    requesterId: string,
    targetHandleOrUserId: string,
    isInviteCodeJoin = false,
    inviteCode?: string,
  ) {
    const circleRes = await this.db.query(
      `SELECT * FROM susu_circles WHERE id = $1 AND status != 'deleted'`,
      [circleId],
    );
    const circle = circleRes.rows[0];
    if (!circle) throw new NotFoundException('Susu circle not found');

    if (isInviteCodeJoin) {
      if (!inviteCode || inviteCode.trim().toUpperCase() !== circle.invite_code) {
        throw new ForbiddenException('Invalid or missing invite code');
      }
    } else if (circle.master_user_id !== requesterId) {
      throw new ForbiddenException('Only the Susu Master can invite members directly');
    }

    let userIdToAdd = targetHandleOrUserId.trim();
    if (userIdToAdd.startsWith('@')) {
      const uRes = await this.db.query(
        `SELECT id FROM users WHERE LOWER(handle) = $1`,
        [userIdToAdd.toLowerCase()],
      );
      if (!uRes.rows[0]) throw new NotFoundException('User @handle not found');
      userIdToAdd = uRes.rows[0].id;
    }

    const countRes = await this.db.query(
      `SELECT COALESCE(MAX(payout_order), 0) AS max_order
       FROM susu_members
       WHERE circle_id = $1`,
      [circleId],
    );
    const nextOrder = Number(countRes.rows[0].max_order) + 1;

    const inserted = await this.db.query(
      `INSERT INTO susu_members (circle_id, user_id, payout_order)
       VALUES ($1, $2, $3)
       ON CONFLICT (circle_id, user_id) DO NOTHING
       RETURNING payout_order`,
      [circleId, userIdToAdd, nextOrder],
    );

    const alreadyMember = inserted.rowCount === 0;
    return {
      joined: true,
      alreadyMember,
      payoutOrder: alreadyMember ? null : inserted.rows[0].payout_order,
    };
  }

  // 3. EDIT RULES (ONLY ALLOWED WHEN ALL MEMBERS HAVE BENEFITED EQUALLY)
  async updateRulesByMaster(
    circleId: string,
    masterUserId: string,
    dto: UpdateCircleRulesDto,
  ) {
    if (
      dto.contributionMinor !== undefined &&
      (!Number.isFinite(dto.contributionMinor) || dto.contributionMinor <= 0)
    ) {
      throw new BadRequestException('Contribution amount must be greater than zero');
    }

    const circleRes = await this.db.query(
      `SELECT * FROM susu_circles WHERE id = $1`,
      [circleId],
    );
    const circle = circleRes.rows[0];
    if (!circle) throw new NotFoundException('Susu not found');
    if (circle.master_user_id !== masterUserId) {
      throw new ForbiddenException('Only the Susu Master can edit rules');
    }

    const stats = await this.db.query(
      `SELECT
         COUNT(*) FILTER (WHERE has_received_this_round = TRUE) AS paid_count,
         COUNT(*) AS total_count
       FROM susu_members
       WHERE circle_id = $1`,
      [circleId],
    );
    const paidCount = Number(stats.rows[0].paid_count);
    const totalCount = Number(stats.rows[0].total_count);

    if (paidCount > 0 && paidCount < totalCount) {
      throw new BadRequestException(
        'Rules, amount, and name are locked until every member has received their payout for this round.',
      );
    }

    const updated = await this.db.query(
      `UPDATE susu_circles
       SET name = COALESCE($1, name),
           contribution_minor = COALESCE($2, contribution_minor),
           laws = COALESCE($3, laws),
           updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [
        dto.name?.trim() ?? null,
        dto.contributionMinor !== undefined
          ? Math.trunc(dto.contributionMinor)
          : null,
        dto.laws ?? null,
        circleId,
      ],
    );
    return updated.rows[0];
  }

  // 4. RELEASE TURN PAYOUT WITH AUTOMATIC NEXT-ROUND DEDUCTION
  async releaseTurnPayout(circleId: string, masterUserId: string) {
    const client = await this.db.getClient();
    try {
      await client.query('BEGIN');

      const cRes = await client.query(
        `SELECT * FROM susu_circles WHERE id = $1 FOR UPDATE`,
        [circleId],
      );
      const circle = cRes.rows[0];
      if (!circle) throw new NotFoundException('Circle not found');
      if (circle.master_user_id !== masterUserId) {
        throw new ForbiddenException('Only the Susu Master can trigger turn release');
      }
      if (circle.status !== 'active') {
        throw new BadRequestException('Susu is currently closed/paused');
      }
      if (new Date() < new Date(circle.next_release_at)) {
        throw new BadRequestException(
          'Vault is time-locked until the scheduled release date',
        );
      }

      const mRes = await client.query(
        `SELECT * FROM susu_members
         WHERE circle_id = $1 AND has_received_this_round = FALSE
         ORDER BY payout_order ASC
         LIMIT 1
         FOR UPDATE`,
        [circleId],
      );
      const beneficiary = mRes.rows[0];
      if (!beneficiary) {
        throw new BadRequestException(
          'All members have received their payout! Ready to start a new round or close.',
        );
      }

      const vaultTotal = BigInt(circle.vault_balance_minor);
      const nextTurnHold = BigInt(circle.contribution_minor);

      if (vaultTotal <= nextTurnHold) {
        throw new BadRequestException(
          'Insufficient vault balance for payout + next round hold',
        );
      }

      const netPayoutToBeneficiary = vaultTotal - nextTurnHold;
      const nextRelease = this.computeNextRelease(circle.duration_interval);

      await client.query(
        `UPDATE susu_members
         SET has_received_this_round = TRUE,
             next_turn_prepaid_minor = next_turn_prepaid_minor + $1
         WHERE id = $2`,
        [nextTurnHold.toString(), beneficiary.id],
      );

      await client.query(
        `UPDATE susu_circles
         SET vault_balance_minor = $1,
             next_release_at = $2,
             updated_at = NOW()
         WHERE id = $3`,
        [nextTurnHold.toString(), nextRelease.toISOString(), circleId],
      );

      await client.query('COMMIT');
      return {
        beneficiaryUserId: beneficiary.user_id,
        grossVaultMinor: vaultTotal.toString(),
        autoDeductedNextRoundMinor: nextTurnHold.toString(),
        netReleasedMinor: netPayoutToBeneficiary.toString(),
        nextReleaseAt: nextRelease,
      };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  // 5. EMERGENCY EARLY WITHDRAWAL (CHARGES PENALTY FEE TO COINGRID)
  async emergencyEarlyWithdraw(
    circleId: string,
    userId: string,
    amountMinor: number,
  ) {
    if (!Number.isFinite(amountMinor) || amountMinor <= 0) {
      throw new BadRequestException('Withdrawal amount must be greater than zero');
    }

    const client = await this.db.getClient();
    try {
      await client.query('BEGIN');

      const cRes = await client.query(
        `SELECT * FROM susu_circles WHERE id = $1 FOR UPDATE`,
        [circleId],
      );
      const circle = cRes.rows[0];
      if (!circle) throw new NotFoundException('Vault not found');

      if (
        circle.pool_type !== 'personal_vault' &&
        circle.master_user_id !== userId
      ) {
        throw new ForbiddenException(
          'Only the Susu Master can authorize emergency group breaks',
        );
      }

      const reqAmount = BigInt(Math.trunc(amountMinor));
      const currentVault = BigInt(circle.vault_balance_minor);
      if (reqAmount > currentVault) {
        throw new BadRequestException(
          'Requested amount exceeds locked vault balance',
        );
      }

      const isEarly = new Date() < new Date(circle.next_release_at);
      const feeBps = BigInt(circle.early_exit_fee_bps ?? 0);
      const feeMinor = isEarly ? (reqAmount * feeBps) / 10000n : 0n;
      const netAmount = reqAmount - feeMinor;

      await client.query(
        `UPDATE susu_circles
         SET vault_balance_minor = vault_balance_minor - $1,
             updated_at = NOW()
         WHERE id = $2`,
        [reqAmount.toString(), circleId],
      );

      if (feeMinor > 0n) {
        await client.query(
          `INSERT INTO platform_fees (circle_id, user_id, reason, fee_minor)
           VALUES ($1, $2, 'EMERGENCY_EARLY_BREAK', $3)`,
          [circleId, userId, feeMinor.toString()],
        );
      }

      await client.query('COMMIT');
      return {
        requestedMinor: reqAmount.toString(),
        earlyBreakFeeMinor: feeMinor.toString(),
        netReleasedMinor: netAmount.toString(),
      };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  // 6. CLOSE (PAUSE / REOPEN) OR DELETE SUSU (ONLY WHEN SETTLED)
  async setCircleStatus(
    circleId: string,
    masterUserId: string,
    action: 'closed' | 'active' | 'deleted',
  ) {
    const cRes = await this.db.query(
      `SELECT * FROM susu_circles WHERE id = $1`,
      [circleId],
    );
    const circle = cRes.rows[0];
    if (!circle) throw new NotFoundException('Susu not found');
    if (circle.master_user_id !== masterUserId) {
      throw new ForbiddenException(
        'Only the Susu Master can close, reopen, or delete',
      );
    }
    if (action === 'deleted' && BigInt(circle.vault_balance_minor) > 0n) {
      throw new BadRequestException(
        'Cannot delete a Susu while money is still inside the vault. Disburse or settle first.',
      );
    }
    const updated = await this.db.query(
      `UPDATE susu_circles
       SET status = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [action, circleId],
    );
    return updated.rows[0];
  }

  async listMyCircles(userId: string) {
    const res = await this.db.query(
      `SELECT c.*,
              u.handle AS master_handle,
              (c.master_user_id = $1) AS is_master,
              (SELECT COUNT(*)::int FROM susu_members m WHERE m.circle_id = c.id) AS member_count,
              (SELECT COUNT(*)::int FROM susu_members m WHERE m.circle_id = c.id AND m.has_received_this_round = TRUE) AS cycles_completed
       FROM susu_circles c
       JOIN users u ON u.id = c.master_user_id
       JOIN susu_members me ON me.circle_id = c.id AND me.user_id = $1
       WHERE c.status != 'deleted'
       ORDER BY c.created_at DESC`,
      [userId],
    );
    return res.rows;
  }

  async inviteHandleToPrivateSusu(
    circleId: string,
    masterUserId: string,
    targetHandle: string,
  ) {
    const circleRes = await this.db.query(
      `SELECT * FROM susu_circles WHERE id = $1 AND status != 'deleted'`,
      [circleId],
    );
    const circle = circleRes.rows[0];
    if (!circle) throw new NotFoundException('Susu not found');
    if (circle.master_user_id !== masterUserId) {
      throw new ForbiddenException('Only the Susu Master can send invites');
    }

    const clean = targetHandle.startsWith('@')
      ? targetHandle.toLowerCase()
      : `@${targetHandle.toLowerCase()}`;
    const uRes = await this.db.query(`SELECT id FROM users WHERE handle = $1`, [clean]);
    if (!uRes.rows[0]) throw new NotFoundException('Member @handle not found');
    const invitedUserId = uRes.rows[0].id;

    await this.db.query(
      `INSERT INTO susu_invites (circle_id, invited_user_id, invited_by_user_id, status)
       VALUES ($1, $2, $3, 'pending')
       ON CONFLICT (circle_id, invited_user_id)
       DO UPDATE SET status = 'pending', created_at = NOW()`,
      [circleId, invitedUserId, masterUserId],
    );

    return { invited: true, handle: clean };
  }

  // 4. ACCEPT PUBLIC JOIN OR PRIVATE INVITE
  async joinCircle(circleId: string, userId: string) {
    const client = await this.db.getClient();
    try {
      await client.query('BEGIN');
      const countRes = await client.query(
        `SELECT COALESCE(MAX(payout_order), 0)::int AS max_order
         FROM susu_members WHERE circle_id = $1`,
        [circleId],
      );
      const nextOrder = countRes.rows[0].max_order + 1;

      await client.query(
        `INSERT INTO susu_members (circle_id, user_id, payout_order)
         VALUES ($1, $2, $3)
         ON CONFLICT (circle_id, user_id) DO NOTHING`,
        [circleId, userId, nextOrder],
      );

      await client.query(
        `UPDATE susu_invites SET status = 'accepted'
         WHERE circle_id = $1 AND invited_user_id = $2`,
        [circleId, userId],
      );

      await client.query('COMMIT');
      return { joined: true, payoutOrder: nextOrder };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async getCircleDetails(circleId: string) {
    const cRes = await this.db.query(
      `SELECT c.*, u.full_name AS master_name, u.handle AS master_handle
       FROM susu_circles c
       JOIN users u ON u.id = c.master_user_id
       WHERE c.id = $1 AND c.status != 'deleted'`,
      [circleId],
    );
    const circle = cRes.rows[0];
    if (!circle) throw new NotFoundException('Susu not found');

    const membersRes = await this.db.query(
      `SELECT m.id, m.user_id, m.payout_order,
              m.has_received_this_round,
              m.contributed_current_turn,
              m.next_turn_prepaid_minor,
              u.full_name, u.handle
       FROM susu_members m
       JOIN users u ON u.id = m.user_id
       WHERE m.circle_id = $1
       ORDER BY m.payout_order ASC`,
      [circleId],
    );

    const members = membersRes.rows;
    // First member in payout_order who has NOT yet received this round is the Next Beneficiary
    const nextBeneficiary = members.find((m) => !m.has_received_this_round);

    return {
      ...circle,
      memberCount: members.length,
      cyclesCompleted: members.filter((m) => m.has_received_this_round).length,
      nextBeneficiaryUserId: nextBeneficiary ? nextBeneficiary.user_id : null,
      members,
    };
  }

    // Add inside SusuService (src/susu/susu.service.ts):

  async listRegisteredHandles(excludeUserId: string) {
    const res = await this.db.query(
      `SELECT id, handle
       FROM users
       WHERE handle IS NOT NULL AND id != $1
       ORDER BY handle ASC`,
      [excludeUserId],
    );
    return res.rows; // Returns ONLY { id, handle } for strict privacy!
  }

  async listUnifiedVaultFeed(userId: string) {
    // Returns all Susu/Welfare the user belongs to PLUS public Susu circles they haven't joined yet
    const res = await this.db.query(
      `SELECT c.*,
              u.handle AS master_handle,
              EXISTS(
                SELECT 1 FROM susu_members m
                WHERE m.circle_id = c.id AND m.user_id = $1
              ) AS is_member,
              (c.master_user_id = $1) AS is_master,
              (SELECT COUNT(*)::int FROM susu_members m WHERE m.circle_id = c.id) AS member_count,
              (SELECT COUNT(*)::int FROM susu_members m WHERE m.circle_id = c.id AND m.has_received_this_round = TRUE) AS cycles_completed
       FROM susu_circles c
       JOIN users u ON u.id = c.master_user_id
       WHERE c.status != 'deleted'
         AND (
           c.visibility = 'public'
           OR EXISTS(SELECT 1 FROM susu_members m WHERE m.circle_id = c.id AND m.user_id = $1)
         )
       ORDER BY c.created_at DESC`,
      [userId],
    );
    return res.rows;
  }

  async listExploreCircles(userId: string) {
    const res = await this.db.query(
      `SELECT c.*,
              u.handle AS master_handle,
              (SELECT COUNT(*)::int FROM susu_members m WHERE m.circle_id = c.id) AS member_count,
              CASE
                WHEN si.id IS NOT NULL THEN 'private_invite'
                ELSE 'public_open'
              END AS explore_reason
       FROM susu_circles c
       JOIN users u ON u.id = c.master_user_id
       LEFT JOIN susu_invites si
         ON si.circle_id = c.id AND si.invited_user_id = $1 AND si.status = 'pending'
       WHERE c.status = 'active'
         AND c.pool_type = 'susu'
         AND NOT EXISTS (
           SELECT 1 FROM susu_members m WHERE m.circle_id = c.id AND m.user_id = $1
         )
         AND (c.visibility = 'public' OR si.id IS NOT NULL)
       ORDER BY si.created_at DESC NULLS LAST, c.created_at DESC`,
      [userId],
    );
    return res.rows;
  }

    // Add inside SusuService (src/susu/susu.service.ts):
  async matchPhoneContacts(rawPhones: string[]) {
    // Normalize Ghana numbers to last 9 digits (e.g. 241234567) for accurate matching
    const normalized = Array.from(
      new Set(
        (rawPhones || [])
          .map((p) => p.replace(/\D/g, ''))
          .filter((d) => d.length >= 9)
          .map((d) => d.slice(-9)),
      ),
    );

    if (normalized.length === 0) return [];

    const res = await this.db.query(
      `SELECT id, handle, RIGHT(REGEXP_REPLACE(phone, '\\D', '', 'g'), 9) AS last9
       FROM users
       WHERE phone IS NOT NULL
         AND handle IS NOT NULL
         AND RIGHT(REGEXP_REPLACE(phone, '\\D', '', 'g'), 9) = ANY($1::text[])`,
      [normalized],
    );

    return res.rows; // Returns ONLY { id, handle, last9 }
  }

    // Add inside SusuService (src/susu/susu.service.ts):
  async getUserNotifications(userId: string) {
    const alerts: Array<{
      id: string;
      category: 'susu_invite' | 'trustee_sign' | 'susu_due' | 'susu_release';
      title: string;
      message: string;
      targetId: string;
      createdAt: string;
    }> = [];

    // 1. Pending Private Susu Invites
    const invites = await this.db.query(
      `SELECT si.id, si.created_at, c.id AS circle_id, c.name, c.contribution_minor, u.handle AS master_handle
       FROM susu_invites si
       JOIN susu_circles c ON c.id = si.circle_id
       JOIN users u ON u.id = si.invited_by_user_id
       WHERE si.invited_user_id = $1 AND si.status = 'pending' AND c.status = 'active'`,
      [userId],
    );
    for (const inv of invites.rows) {
      alerts.push({
        id: `inv_${inv.id}`,
        category: 'susu_invite',
        title: `Private Susu Invite: ${inv.name}`,
        message: `${inv.master_handle ?? 'Susu Master'} invited you to join (₵${(Number(inv.contribution_minor) / 100).toFixed(2)}/cycle). Open Vaults -> Explore to accept.`,
        targetId: inv.circle_id,
        createdAt: inv.created_at,
      });
    }

    // 2. Welfare Withdrawals Awaiting This Trustee's Signature
    const pendingSigns = await this.db.query(
      `SELECT w.id, w.created_at, w.amount_minor, w.reason, c.id AS circle_id, c.name AS pool_name
       FROM welfare_withdrawals w
       JOIN susu_circles c ON c.id = w.circle_id
       JOIN welfare_trustees wt ON wt.circle_id = c.id AND wt.user_id = $1
       WHERE w.status = 'pending_trustees'
         AND NOT EXISTS (
           SELECT 1 FROM welfare_approvals wa
           WHERE wa.withdrawal_id = w.id AND wa.trustee_user_id = $1
         )`,
      [userId],
    );
    for (const sig of pendingSigns.rows) {
      alerts.push({
        id: `sign_${sig.id}`,
        category: 'trustee_sign',
        title: `Trustee Validation Needed • ${sig.pool_name}`,
        message: `₵${(Number(sig.amount_minor) / 100).toFixed(2)} requested for "${sig.reason}". Tap to review and sign.`,
        targetId: sig.circle_id,
        createdAt: sig.created_at,
      });
    }

    // 3. Active Susu Reminders (Unpaid current cycle or Cycle Ready for Master Release)
    const mySusu = await this.db.query(
      `SELECT c.id, c.name, c.master_user_id, c.contribution_minor, c.next_release_at,
              m.contributed_current_turn
       FROM susu_circles c
       JOIN susu_members m ON m.circle_id = c.id AND m.user_id = $1
       WHERE c.status = 'active' AND c.pool_type = 'susu'`,
      [userId],
    );
    const now = new Date();
    for (const s of mySusu.rows) {
      const releaseDate = new Date(s.next_release_at);
      if (!s.contributed_current_turn) {
        alerts.push({
          id: `due_${s.id}`,
          category: 'susu_due',
          title: `Cycle Contribution Due • ${s.name}`,
          message: `Your ₵${(Number(s.contribution_minor) / 100).toFixed(2)} contribution for the current cycle is pending before ${releaseDate.toDateString()}.`,
          targetId: s.id,
          createdAt: now.toISOString(),
        });
      }
      if (s.master_user_id === userId && now >= releaseDate) {
        alerts.push({
          id: `rel_${s.id}`,
          category: 'susu_release',
          title: `Turn Payout Ready • ${s.name}`,
          message: `Cycle end date reached! Open Susu Master controls to release payout with automatic next-round hold.`,
          targetId: s.id,
          createdAt: s.next_release_at,
        });
      }
    }

    return alerts;
  }

}