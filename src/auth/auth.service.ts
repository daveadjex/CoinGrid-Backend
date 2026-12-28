import {
  ConflictException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { DatabaseService } from '../database/database.service.js';
import { LoginDto, RegisterDto } from './dto/auth.dto.js';

@Injectable()
export class AuthService {
  constructor(
    private readonly db: DatabaseService,
    private readonly jwtService: JwtService,
  ) {}

  async register(dto: RegisterDto) {
    const client = await this.db.getClient();
    const email = dto.email.toLowerCase().trim();
    const currency = dto.defaultCurrency || 'GHS';
        const rawHandle = dto.handle?.trim().toLowerCase();
    const handle = rawHandle
      ? (rawHandle.startsWith('@') ? rawHandle : `@${rawHandle}`)
      : null;

    try {
      await client.query('BEGIN');

      const existing = await client.query(
        `SELECT id FROM users
         WHERE email = $1
            OR ($2::text IS NOT NULL AND phone = $2)
            OR ($3::text IS NOT NULL AND handle = $3)`,
        [email, dto.phone || null, handle],
      );
      if (existing.rows.length > 0) {
        throw new ConflictException('Email, phone, or @handle is already registered');
      }


      const passwordHash = await bcrypt.hash(dto.password, 12);

      const userRes = await client.query(
        `INSERT INTO users (email, phone, full_name, handle, password_hash, default_currency)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, email, phone, full_name, handle, default_currency, created_at`,
        [email, dto.phone || null, dto.fullName.trim(), handle, passwordHash, currency],
      );
      const user = userRes.rows[0];

      // Create ONLY the user's central CoinGrid In-App Balance wallet (zero fake MoMo wallets)
      await client.query(
        `INSERT INTO wallets (id, user_id, name, type, provider, currency, balance_minor, color_hex)
         VALUES ($1, $2, 'CoinGrid Balance', 'in_app', 'CoinGrid', $3, 0, '#00B853')`,
        [randomUUID(), user.id, currency],
      );


      // Seed starter categories (Personal + Hustle)
      const starterCategories = [
        { name: 'Salary & Wages', type: 'income', scope: 'personal', icon: 'briefcase' },
        { name: 'Hustle & Sales', type: 'income', scope: 'business', icon: 'store' },
        { name: 'Food & Dining', type: 'expense', scope: 'personal', icon: 'utensils' },
        { name: 'Transport', type: 'expense', scope: 'personal', icon: 'car' },
        { name: 'Airtime & Data', type: 'expense', scope: 'personal', icon: 'wifi' },
        { name: 'Bills & Utilities', type: 'expense', scope: 'personal', icon: 'zap' },
        { name: 'Inventory & Stock', type: 'expense', scope: 'business', icon: 'package' },
      ];

      for (const c of starterCategories) {
        await client.query(
          `INSERT INTO categories (id, user_id, name, type, scope, icon_name)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [randomUUID(), user.id, c.name, c.type, c.scope, c.icon],
        );
      }

      await client.query('COMMIT');

      const token = this.jwtService.sign({ sub: user.id, email: user.email });
      return { accessToken: token, user };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async login(dto: LoginDto) {
    const email = dto.email.toLowerCase().trim();
    const res = await this.db.query(
      `SELECT id, email, phone, full_name, password_hash, default_currency
       FROM users WHERE email = $1`,
      [email],
    );

    const user = res.rows[0];
    if (!user) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const isValid = await bcrypt.compare(dto.password, user.password_hash);
    if (!isValid) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const token = this.jwtService.sign({ sub: user.id, email: user.email });
    const { password_hash, ...safeUser } = user;

    return { accessToken: token, user: safeUser };
  }

  async getProfile(userId: string) {
    const res = await this.db.query(
      `SELECT id, email, phone, full_name, default_currency, created_at
       FROM users WHERE id = $1`,
      [userId],
    );
    return res.rows[0];
  }

    async updateProfile(
    userId: string,
    dto: { fullName?: string; handle?: string; phone?: string },
  ) {
    let normalizedHandle: string | undefined;
    if (dto.handle !== undefined && dto.handle.trim() !== '') {
      const clean = dto.handle.trim().toLowerCase();
      normalizedHandle = clean.startsWith('@') ? clean : `@${clean}`;

      const conflict = await this.db.query(
        `SELECT id FROM users WHERE handle = $1 AND id != $2`,
        [normalizedHandle, userId],
      );
      if (conflict.rows.length > 0) {
        throw new ConflictException('That @handle is already taken by another user');
      }
    }

    const res = await this.db.query(
      `UPDATE users
       SET full_name = COALESCE($1, full_name),
           handle = COALESCE($2, handle),
           phone = COALESCE($3, phone)
       WHERE id = $4
       RETURNING id, email, phone, full_name, handle, default_currency, created_at`,
      [
        dto.fullName?.trim() || null,
        normalizedHandle || null,
        dto.phone?.trim() || null,
        userId,
      ],
    );

    return res.rows[0];
  }
}
