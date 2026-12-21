import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { WorksModule } from './works/works.module';
import { AuthModule } from './auth/auth.module';
import { User } from './users/user.entity';
import { CreateUsers1791450000000 } from './migrations/1791450000000-CreateUsers';
import { AlignUsers1791450000001 } from './migrations/1791450000001-AlignUsers';
import { EmailVerification1791450000002 } from './migrations/1791450000002-EmailVerification';
import { CreateResearch1791450000003 } from './migrations/1791450000003-CreateResearch';
import { ResearchFreezeShare1791450000004 } from './migrations/1791450000004-ResearchFreezeShare';
import { UserTokenVersion1791450000005 } from './migrations/1791450000005-UserTokenVersion';
import { UserTermsAccepted1791450000006 } from './migrations/1791450000006-UserTermsAccepted';
import { Research, ResearchItem, ResearchShare } from './research/research.entity';
import { ResearchModule } from './research/research.module';

// Application accounts stay in PostgreSQL; bibliometric data stays in Trino.
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        type: 'postgres' as const,
        host: config.get<string>('DB_HOST', 'localhost'),
        port: config.get<number>('DB_PORT', 5433),
        // No fallback: a missing env var must stop startup, not log in with a guessable default.
        username: config.getOrThrow<string>('DB_USER'),
        password: config.getOrThrow<string>('DB_PASSWORD'),
        database: config.get<string>('DB_NAME', 'insyx'),
        ssl: config.get<string>('DB_SSL') === 'true' ? { rejectUnauthorized: false } : false,
        entities: [User, Research, ResearchItem, ResearchShare],
        migrations: [
          CreateUsers1791450000000,
          AlignUsers1791450000001,
          EmailVerification1791450000002,
          CreateResearch1791450000003,
          ResearchFreezeShare1791450000004,
          UserTokenVersion1791450000005,
          UserTermsAccepted1791450000006,
        ],
        migrationsRun: true,
        synchronize: false,
      }),
    }),
    // Loose global default; auth endpoints throttle tighter via @Throttle in AuthController.
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 300 }]),
    WorksModule,
    AuthModule,
    ResearchModule,
  ],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class AppModule {}
