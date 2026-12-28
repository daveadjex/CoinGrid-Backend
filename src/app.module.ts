import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { AuthController } from './auth/auth.controller.js';
import { AuthService } from './auth/auth.service.js';
import { JwtStrategy } from './auth/jwt.strategy.js';
import { DatabaseService } from './database/database.service.js';
import { SyncController } from './sync/sync.controller.js';
import { SyncService } from './sync/sync.service.js';
import { SusuService } from './susu/susu.service.js';
import { PaymentsService } from './payments/payments.service.js';
import { AppController } from './app.controller.js';
import { PaymentsController } from './payments/payments.controller.js';
import { SusuController } from './susu/susu.controller.js';
import { WalletsController } from './wallets/wallets.controller.js';
import { WalletsService } from './wallets/wallets.service.js';
import { KycController } from './kyc/kyc.controller.js';
import { KycService } from './kyc/kyc.service.js';

@Module({
  imports: [
    PassportModule.register({ defaultStrategy: 'jwt' }),
        JwtModule.register({
      secret: process.env.JWT_SECRET || 'dev_secret_change_me',
      signOptions: {
        expiresIn: (process.env.JWT_EXPIRES_IN || '30d') as any,
      },
    }),
  ],
  controllers: [
    AppController,
    AuthController,
    SyncController,
    SusuController,
    PaymentsController,
    WalletsController,
    KycController,
  ],
  providers: [DatabaseService,
    AuthService,
    JwtStrategy,
    SyncService,
    SusuService,
    PaymentsService,
    WalletsService,
    KycService,
  ],
})
export class AppModule {}
