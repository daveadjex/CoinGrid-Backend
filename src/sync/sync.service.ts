import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';

export interface SyncRequestDto {
  lastSyncedAt?: string; // ISO timestamp (null on first sync)
  wallets?: any[];
  categories?: any[];
  pots?: any[];
  transactions?: any[];
}

@Injectable()
export class SyncService {
  constructor(private readonly db: DatabaseService) {}

  async synchronize(userId: string, payload: SyncRequestDto) {
    const client = await this.db.getClient();
    const serverTime = new Date().toISOString();
    const since = payload.lastSyncedAt || '1970-01-01T00:00:00.000Z';

    try {
      await client.query('BEGIN');

      // 1. UPSERT WALLETS
      for (const w of payload.wallets ?? []) {
        await client.query(
          `INSERT INTO wallets (id, user_id, name, type, provider, currency, balance_minor, color_hex, is_archived, updated_at, deleted_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT (id) DO UPDATE SET
             name = EXCLUDED.name,
             type = EXCLUDED.type,
             provider = EXCLUDED.provider,
             balance_minor = EXCLUDED.balance_minor,
             color_hex = EXCLUDED.color_hex,
             is_archived = EXCLUDED.is_archived,
             updated_at = EXCLUDED.updated_at,
             deleted_at = EXCLUDED.deleted_at
           WHERE wallets.user_id = $2 AND EXCLUDED.updated_at > wallets.updated_at`,
          [w.id, userId, w.name, w.type, w.provider, w.currency, w.balance_minor, w.color_hex, w.is_archived, w.updated_at, w.deleted_at],
        );
      }

      // 2. UPSERT CATEGORIES
      for (const c of payload.categories ?? []) {
        await client.query(
          `INSERT INTO categories (id, user_id, name, type, scope, icon_name, budget_limit_minor, updated_at, deleted_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (id) DO UPDATE SET
             name = EXCLUDED.name,
             type = EXCLUDED.type,
             scope = EXCLUDED.scope,
             icon_name = EXCLUDED.icon_name,
             budget_limit_minor = EXCLUDED.budget_limit_minor,
             updated_at = EXCLUDED.updated_at,
             deleted_at = EXCLUDED.deleted_at
           WHERE categories.user_id = $2 AND EXCLUDED.updated_at > categories.updated_at`,
          [c.id, userId, c.name, c.type, c.scope, c.icon_name, c.budget_limit_minor, c.updated_at, c.deleted_at],
        );
      }

      // 3. UPSERT POTS
      for (const p of payload.pots ?? []) {
        await client.query(
          `INSERT INTO pots (id, user_id, name, pot_type, target_minor, current_minor, deadline, updated_at, deleted_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (id) DO UPDATE SET
             name = EXCLUDED.name,
             pot_type = EXCLUDED.pot_type,
             target_minor = EXCLUDED.target_minor,
             current_minor = EXCLUDED.current_minor,
             deadline = EXCLUDED.deadline,
             updated_at = EXCLUDED.updated_at,
             deleted_at = EXCLUDED.deleted_at
           WHERE pots.user_id = $2 AND EXCLUDED.updated_at > pots.updated_at`,
          [p.id, userId, p.name, p.pot_type, p.target_minor, p.current_minor, p.deadline, p.updated_at, p.deleted_at],
        );
      }

      // 4. UPSERT TRANSACTIONS
      for (const t of payload.transactions ?? []) {
        await client.query(
          `INSERT INTO transactions (id, user_id, wallet_id, to_wallet_id, category_id, pot_id, type, amount_minor, fee_minor, note, counterparty, sms_reference, occurred_at, updated_at, deleted_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
           ON CONFLICT (id) DO UPDATE SET
             wallet_id = EXCLUDED.wallet_id,
             to_wallet_id = EXCLUDED.to_wallet_id,
             category_id = EXCLUDED.category_id,
             pot_id = EXCLUDED.pot_id,
             type = EXCLUDED.type,
             amount_minor = EXCLUDED.amount_minor,
             fee_minor = EXCLUDED.fee_minor,
             note = EXCLUDED.note,
             counterparty = EXCLUDED.counterparty,
             occurred_at = EXCLUDED.occurred_at,
             updated_at = EXCLUDED.updated_at,
             deleted_at = EXCLUDED.deleted_at
           WHERE transactions.user_id = $2 AND EXCLUDED.updated_at > transactions.updated_at`,
          [t.id, userId, t.wallet_id, t.to_wallet_id, t.category_id, t.pot_id, t.type, t.amount_minor, t.fee_minor, t.note, t.counterparty, t.sms_reference, t.occurred_at, t.updated_at, t.deleted_at],
        );
      }

      // 5. PULL DELTAS SINCE lastSyncedAt
      const [walletsRes, categoriesRes, potsRes, txRes] = await Promise.all([
        client.query(`SELECT * FROM wallets WHERE user_id = $1 AND updated_at > $2`, [userId, since]),
        client.query(`SELECT * FROM categories WHERE user_id = $1 AND updated_at > $2`, [userId, since]),
        client.query(`SELECT * FROM pots WHERE user_id = $1 AND updated_at > $2`, [userId, since]),
        client.query(`SELECT * FROM transactions WHERE user_id = $1 AND updated_at > $2`, [userId, since]),
      ]);

      await client.query('COMMIT');

      return {
        serverTime,
        changes: {
          wallets: walletsRes.rows,
          categories: categoriesRes.rows,
          pots: potsRes.rows,
          transactions: txRes.rows,
        },
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}
