import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { UsersModule } from '../users/users.module';
import { UsersController } from '../users/users.controller';
import { AuthController } from './auth.controller';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import { MailerService } from './mailer.service';

@Module({
  imports: [
    UsersModule,
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.getOrThrow<string>('JWT_SECRET'),
      }),
    }),
  ],
  // Profile routes use the same JWT guard and store as authentication.
  controllers: [AuthController, UsersController],
  providers: [AuthService, AuthGuard, MailerService],
  // JwtModule too: @UseGuards(AuthGuard) in another module (works) builds the
  // guard there, so its JwtService must be visible in that module.
  exports: [AuthGuard, JwtModule],
})
export class AuthModule {}
