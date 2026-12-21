import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { AuthController } from './auth/auth.controller.js';
import { AuthService } from './auth/auth.service.js';
import { JwtStrategy } from './auth/jwt.strategy.js';
import { DatabaseService } from './database/database.service.js';
import { SyncController } from './sync/sync.controller.js';
import { SyncService } from './sync/sync.service.js';
import { AppController } from './app.controller.js';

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
  controllers: [AuthController, SyncController, AppController],
  providers: [DatabaseService, AuthService, JwtStrategy, SyncService],
})
export class AppModule {}
