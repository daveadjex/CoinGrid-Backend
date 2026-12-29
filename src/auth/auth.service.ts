import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { DatabaseService } from '../database/database.service.js';
import { LoginDto, RegisterDto } from './dto/auth.dto.js';

type DbError = {
  code?: string;
  constraint?: string;
  detail?: string;
  message?: string;
};

@Injectable()
export class AuthService {
  private static readonly ALLOWED_CURRENCIES = new Set(['GHS', 'USD', 'EUR', 'GBP', 'XOF']);
  private static readonly HANDLE_REGEX = /^@[a-z0-9_]{2,24}$/;
  private static readonly OTP_TTL_MS = 10 * 60 * 1000;
  private static readonly SMS_TIMEOUT_MS = 8000;

  constructor(
    private readonly db: DatabaseService,
    private readonly jwtService: JwtService,
  ) {}

  private normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  private normalizeCurrency(currency?: string): string {
    const code = (currency || 'GHS').trim().toUpperCase();
    if (!AuthService.ALLOWED_CURRENCIES.has(code)) {
      throw new BadRequestException(`Unsupported currency: ${code}`);
    }
    return code;
  }

  private normalizeHandle(raw?: string | null): string | null {
    if (raw === undefined || raw === null) return null;
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) return null;
    const handle = trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
    if (!AuthService.HANDLE_REGEX.test(handle)) {
      throw new BadRequestException(
        '@handle must be 2–24 characters using lowercase letters, numbers, or underscores.',
      );
    }
    return handle;
  }

  private normalizeGhanaPhone(phone: string): string {
    const digits = phone.replace(/\D/g, '');
    if (digits.startsWith('233') && digits.length === 12) return digits;
    if (digits.startsWith('0') && digits.length === 10) {
      return `233${digits.slice(1)}`;
    }
    return digits;
  }

  private maskPhone(phone: string): string {
    const clean = phone.trim();
    return clean.length >= 4 ? `•••• ${clean.slice(-4)}` : 'your registered phone';
  }

  private mapUniqueConstraintError(err: DbError): ConflictException {
    const target = `${err.constraint || ''} ${err.detail || ''}`.toLowerCase();
    if (target.includes('handle')) {
      return new ConflictException('That @handle is already registered.');
    }
    if (target.includes('phone')) {
      return new ConflictException('That phone number is already registered.');
    }
    if (target.includes('email')) {
      return new ConflictException('That email address is already registered.');
    }
    return new ConflictException('Email, phone number, or @handle is already registered.');
  }

  async register(dto: RegisterDto) {
    const client = await this.db.getClient();
    const email = this.normalizeEmail(dto.email);
    const currency = this.normalizeCurrency(dto.defaultCurrency);
    const handle = this.normalizeHandle(dto.handle);
    const phone = dto.phone?.trim() ? this.normalizeGhanaPhone(dto.phone) : null;
    const fullName = dto.fullName.trim();

    if (!fullName) {
      throw new BadRequestException('Full name is required.');
    }
    if (!dto.password || dto.password.length < 6) {
      throw new BadRequestException('Password must be at least 6 characters.');
    }

    try {
      await client.query('BEGIN');

      const existing = await client.query(
        `SELECT email, phone, handle FROM users
         WHERE LOWER(email) = $1
            OR ($2::text IS NOT NULL AND phone = $2)
            OR ($3::text IS NOT NULL AND LOWER(handle) = $3)
         LIMIT 1`,
        [email, phone, handle],
      );

      if (existing.rows.length > 0) {
        const row = existing.rows[0];
        if (row.email?.toLowerCase() === email) {
          throw new ConflictException('Email address is already registered.');
        }
        if (phone && row.phone === phone) {
          throw new ConflictException('Phone number is already registered.');
        }
        if (handle && row.handle?.toLowerCase() === handle) {
          throw new ConflictException('That @handle is already registered.');
        }
        throw new ConflictException('Email, phone, or @handle is already registered.');
      }

      const passwordHash = await bcrypt.hash(dto.password, 12);

      const userRes = await client.query(
        `INSERT INTO users (email, phone, full_name, handle, password_hash, default_currency)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, email, phone, full_name, handle, default_currency, created_at`,
        [email, phone, fullName, handle, passwordHash, currency],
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
    } catch (error: unknown) {
      await client.query('ROLLBACK');
      if (error instanceof HttpException) {
        throw error;
      }
      const dbErr = error as DbError;
      if (dbErr?.code === '23505') {
        throw this.mapUniqueConstraintError(dbErr);
      }
      if (dbErr?.code === '22P02' || dbErr?.code === '23502') {
        throw new BadRequestException('Invalid registration data provided.');
      }
      throw new InternalServerErrorException('Could not complete registration.');
    } finally {
      client.release();
    }
  }

  async login(dto: LoginDto) {
    const email = this.normalizeEmail(dto.email);
    const res = await this.db.query(
      `SELECT id, email, phone, full_name, handle, password_hash, default_currency
       FROM users WHERE LOWER(email) = $1 LIMIT 1`,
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
    const { password_hash: _hash, ...safeUser } = user;

    return { accessToken: token, user: safeUser };
  }

  async getProfile(userId: string) {
    const res = await this.db.query(
      `SELECT id, email, phone, full_name, handle, default_currency, created_at
       FROM users WHERE id = $1`,
      [userId],
    );
    return res.rows[0] ?? null;
  }

  async updateProfile(
    userId: string,
    dto: { fullName?: string; handle?: string; phone?: string },
  ) {
    const normalizedHandle =
      dto.handle !== undefined ? this.normalizeHandle(dto.handle) : undefined;
    const normalizedPhone =
      dto.phone !== undefined && dto.phone.trim() !== ''
        ? this.normalizeGhanaPhone(dto.phone)
        : undefined;
    const normalizedName =
      dto.fullName !== undefined && dto.fullName.trim() !== ''
        ? dto.fullName.trim()
        : undefined;

    if (normalizedHandle) {
      const conflict = await this.db.query(
        `SELECT id FROM users WHERE LOWER(handle) = $1 AND id != $2 LIMIT 1`,
        [normalizedHandle, userId],
      );
      if (conflict.rows.length > 0) {
        throw new ConflictException('That @handle is already taken by another user');
      }
    }

    try {
      const res = await this.db.query(
        `UPDATE users
         SET full_name = COALESCE($1, full_name),
             handle = COALESCE($2, handle),
             phone = COALESCE($3, phone)
         WHERE id = $4
         RETURNING id, email, phone, full_name, handle, default_currency, created_at`,
        [
          normalizedName ?? null,
          normalizedHandle ?? null,
          normalizedPhone ?? null,
          userId,
        ],
      );

      return res.rows[0] ?? null;
    } catch (error: unknown) {
      const dbErr = error as DbError;
      if (dbErr?.code === '23505') {
        throw this.mapUniqueConstraintError(dbErr);
      }
      throw error;
    }
  }

  // 1. REQUEST PASSWORD RESET OTP (Finds user by email, @handle, or phone & texts OTP)
  async requestPasswordReset(identifier: string) {
    const trimmed = identifier.trim();
    const clean = trimmed.toLowerCase();
    const normalizedPhone = this.normalizeGhanaPhone(trimmed);

    const res = await this.db.query(
      `SELECT id, phone, email FROM users
       WHERE LOWER(email) = $1
          OR LOWER(handle) = $1
          OR phone = $2
          OR phone = $3
       LIMIT 1`,
      [clean, trimmed, normalizedPhone],
    );

    const user = res.rows[0];
    if (!user || !user.phone) {
      throw new BadRequestException(
        'No account with a registered phone number was found for that email or @handle.',
      );
    }

    const apiKey = process.env.ARKESEL_API_KEY;
    if (!apiKey) {
      throw new InternalServerErrorException('SMS service is not configured.');
    }

    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const otpHash = await bcrypt.hash(otp, 10);
    const expiresAt = new Date(Date.now() + AuthService.OTP_TTL_MS);

    const client = await this.db.getClient();
    try {
      await client.query('BEGIN');
      await client.query(`DELETE FROM password_reset_otps WHERE user_id = $1`, [
        user.id,
      ]);
      await client.query(
        `INSERT INTO password_reset_otps (user_id, phone_number, otp_hash, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [user.id, user.phone, otpHash, expiresAt.toISOString()],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), AuthService.SMS_TIMEOUT_MS);

    try {
      const smsRes = await fetch('https://sms.arkesel.com/api/v2/sms/send', {
        method: 'POST',
        headers: {
          'api-key': apiKey,
          'Content-Type': 'application/json',
        },
        signal: controller.signal,
        body: JSON.stringify({
          sender: process.env.SMS_SENDER_ID || 'CoinGrid',
          message: `Your CoinGrid password reset code is ${otp}. Valid for 10 minutes.`,
          recipients: [this.normalizeGhanaPhone(user.phone)],
        }),
      });

      if (!smsRes.ok) {
        throw new BadRequestException('Could not send reset SMS. Try again shortly.');
      }
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new BadRequestException('Could not send reset SMS. Try again shortly.');
    } finally {
      clearTimeout(timeout);
    }

    return {
      sent: true,
      userId: user.id,
      maskedPhone: this.maskPhone(user.phone),
    };
  }

  // 2. VERIFY OTP & SET NEW PASSWORD
  async confirmPasswordReset(dto: {
    userId: string;
    otpCode: string;
    newPassword: string;
  }) {
    if (!dto.newPassword || dto.newPassword.length < 6) {
      throw new BadRequestException('New password must be at least 6 characters.');
    }

    const res = await this.db.query(
      `SELECT id, otp_hash, expires_at FROM password_reset_otps
       WHERE user_id = $1
       ORDER BY created_at DESC LIMIT 1`,
      [dto.userId],
    );

    const record = res.rows[0];
    if (!record) {
      throw new BadRequestException('No active reset request found. Request a new code.');
    }

    if (Date.now() > new Date(record.expires_at).getTime()) {
      await this.db.query(`DELETE FROM password_reset_otps WHERE user_id = $1`, [
        dto.userId,
      ]);
      throw new BadRequestException('Reset code expired. Please request a new code.');
    }

    const valid = await bcrypt.compare(dto.otpCode.trim(), record.otp_hash);
    if (!valid) {
      throw new BadRequestException('Invalid verification code.');
    }

    const newHash = await bcrypt.hash(dto.newPassword, 12);
    const client = await this.db.getClient();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [
        newHash,
        dto.userId,
      ]);
      await client.query(`DELETE FROM password_reset_otps WHERE user_id = $1`, [
        dto.userId,
      ]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    return { reset: true };
  }

  async changePassword(
    userId: string,
    dto: { currentPassword: string; newPassword: string },
  ) {
    if (!dto.newPassword || dto.newPassword.length < 6) {
      throw new BadRequestException('New password must be at least 6 characters.');
    }

    const res = await this.db.query(
      `SELECT password_hash FROM users WHERE id = $1`,
      [userId],
    );
    const user = res.rows[0];
    if (!user) {
      throw new BadRequestException('User not found.');
    }

    const valid = await bcrypt.compare(dto.currentPassword, user.password_hash);
    if (!valid) {
      throw new BadRequestException('Current password is incorrect.');
    }

    const newHash = await bcrypt.hash(dto.newPassword, 12);
    await this.db.query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [
      newHash,
      userId,
    ]);

    return { changed: true };
  }
}