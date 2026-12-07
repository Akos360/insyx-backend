import { randomBytes, createHash } from 'crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { OAuth2Client } from 'google-auth-library';
import { User } from '../users/user.entity';
import { UsersService } from '../users/users.service';
import { ACCESS_TOKEN_TTL, REFRESH_TOKEN_TTL } from './auth.constants';
import { MailerService } from './mailer.service';
import type { AccessTokenPayload, AuthUserResponse, RefreshTokenPayload } from './auth.types';
import type { UpdateProfileDto } from './dto/update-profile.dto';

const BCRYPT_ROUNDS = 10;
// Same message for unknown email and wrong password, so login never reveals whether an account exists.
const INVALID_CREDENTIALS = 'Invalid email or password';
const RESET_TOKEN_TTL_MS = 30 * 60 * 1000;
const VERIFY_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
/** Error code the frontend matches to offer "resend the verification email". */
export const EMAIL_NOT_VERIFIED = 'EMAIL_NOT_VERIFIED';

function hashToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

@Injectable()
export class AuthService {
  private readonly googleClient: OAuth2Client;

  // Refresh-token revocation. Belongs on the `users` table, but that table's
  // migrations live in insyx-database (never edited by this project) — a
  // schema change needs a PR to Nikita, not something this repo can do on
  // its own. In-memory instead: resets to 0 for everyone on a server
  // restart, which re-validates any previously-revoked token — acceptable
  // at thesis scale (same tradeoff already accepted for the response cache,
  // see works.module.ts), revisit once the real column exists.
  private readonly tokenVersions = new Map<string, number>();

  private tokenVersion(userId: string): number {
    return this.tokenVersions.get(userId) ?? 0;
  }

  /** Invalidates every refresh token issued to this user before now. */
  revokeRefreshTokens(userId: string): void {
    this.tokenVersions.set(userId, this.tokenVersion(userId) + 1);
  }

  constructor(
    private readonly users: UsersService,
    private readonly jwt: JwtService,
    private readonly mailer: MailerService,
    private readonly config: ConfigService,
  ) {
    this.googleClient = new OAuth2Client(this.config.get<string>('GOOGLE_CLIENT_ID'));
  }

  async register(email: string, password: string): Promise<User> {
    const existing = await this.users.findByEmail(email);
    if (existing) throw new ConflictException('Email already registered');

    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const user = await this.users.create(email, passwordHash);
    await this.sendVerification(user.id, user.email);
    return user;
  }

  /** Emails a fresh single-use link; a newer link replaces the older one. */
  private async sendVerification(userId: string, email: string): Promise<void> {
    const rawToken = randomBytes(32).toString('hex');
    await this.users.setVerifyToken(userId, hashToken(rawToken), new Date(Date.now() + VERIFY_TOKEN_TTL_MS));
    const frontendUrl = this.config.get<string>('FRONTEND_URL', 'http://127.0.0.1:8081');
    await this.mailer.sendVerificationEmail(email, `${frontendUrl}/verify-email?token=${rawToken}`);
  }

  async verifyEmail(rawToken: string): Promise<User> {
    const user = await this.users.findByVerifyTokenHash(hashToken(rawToken));
    if (!user || !user.verifyTokenExpiresAt || user.verifyTokenExpiresAt.getTime() < Date.now()) {
      throw new BadRequestException('This verification link is invalid or has expired');
    }
    await this.users.markEmailVerified(user.id);
    return { ...user, emailVerified: true, verifyTokenHash: null, verifyTokenExpiresAt: null };
  }

  // Resolves the same way whether or not the email exists or is already verified, to prevent account enumeration.
  async resendVerification(email: string): Promise<void> {
    const user = await this.users.findByEmail(email);
    if (!user || user.emailVerified) return;
    await this.sendVerification(user.id, user.email);
  }

  async validateCredentials(email: string, password: string): Promise<User> {
    const user = await this.users.findByEmail(email);
    if (!user) throw new UnauthorizedException(INVALID_CREDENTIALS);

    // Google-only account — never had a local password to check against.
    if (!user.passwordHash) throw new UnauthorizedException(INVALID_CREDENTIALS);

    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) throw new UnauthorizedException(INVALID_CREDENTIALS);

    // Checked only after the password, so it can't be used to probe which emails exist.
    if (!user.emailVerified) {
      throw new ForbiddenException({ message: 'Confirm your email first: open the link we sent you.', code: EMAIL_NOT_VERIFIED });
    }

    return user;
  }

  // Resolves the same way whether or not the email exists, to prevent account enumeration.
  async requestPasswordReset(email: string): Promise<void> {
    const user = await this.users.findByEmail(email);
    if (!user) return;

    const rawToken = randomBytes(32).toString('hex');
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(Date.now() + RESET_TOKEN_TTL_MS);
    await this.users.setResetToken(user.id, tokenHash, expiresAt);

    const frontendUrl = this.config.get<string>('FRONTEND_URL', 'http://127.0.0.1:8081');
    const resetUrl = `${frontendUrl}/reset-password?token=${rawToken}`;
    await this.mailer.sendPasswordResetEmail(user.email, resetUrl);
  }

  async resetPassword(rawToken: string, newPassword: string): Promise<User> {
    const user = await this.users.findByResetTokenHash(hashToken(rawToken));
    if (!user || !user.resetTokenExpiresAt || user.resetTokenExpiresAt.getTime() < Date.now()) {
      throw new BadRequestException('This reset link is invalid or has expired');
    }

    const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    await this.users.updatePassword(user.id, passwordHash);
    await this.users.clearResetToken(user.id);
    // The reset link reached this inbox, which proves the address too.
    if (!user.emailVerified) await this.users.markEmailVerified(user.id);
    this.revokeRefreshTokens(user.id);

    return { ...user, passwordHash, emailVerified: true };
  }

  async loginWithGoogle(idToken: string): Promise<User> {
    const ticket = await this.googleClient
      .verifyIdToken({ idToken, audience: this.config.get<string>('GOOGLE_CLIENT_ID') })
      .catch(() => {
        throw new UnauthorizedException('Invalid Google credential');
      });

    const payload = ticket.getPayload();
    if (!payload?.email || !payload.email_verified) {
      throw new UnauthorizedException('Invalid Google credential');
    }
    const { sub: googleId, email } = payload;

    const byGoogleId = await this.users.findByGoogleId(googleId);
    if (byGoogleId) return byGoogleId;

    const byEmail = await this.users.findByEmail(email);
    if (byEmail) {
      // An unverified account may have been registered by someone else with this
      // address before its owner arrived. Google has just proven ownership, so the
      // account becomes the Google user's alone: drop that password and end its sessions.
      const takeOver = !byEmail.emailVerified && byEmail.passwordHash !== null;
      if (takeOver) {
        await this.users.updatePassword(byEmail.id, null);
        this.revokeRefreshTokens(byEmail.id);
      }
      await this.users.linkGoogleId(byEmail.id, googleId);
      return {
        ...byEmail,
        googleId,
        emailVerified: true,
        passwordHash: takeOver ? null : byEmail.passwordHash,
      };
    }

    return this.users.createFromGoogle(email, googleId);
  }

  async issueTokens(user: User): Promise<{ accessToken: string; refreshToken: string }> {
    const accessPayload: AccessTokenPayload = { sub: user.id, email: user.email, type: 'access' };
    const refreshPayload: RefreshTokenPayload = {
      sub: user.id,
      type: 'refresh',
      v: this.tokenVersion(user.id),
    };

    const [accessToken, refreshToken] = await Promise.all([
      this.jwt.signAsync(accessPayload, { expiresIn: ACCESS_TOKEN_TTL }),
      this.jwt.signAsync(refreshPayload, { expiresIn: REFRESH_TOKEN_TTL }),
    ]);

    return { accessToken, refreshToken };
  }

  async refreshAccessToken(refreshToken: string): Promise<string> {
    let payload: RefreshTokenPayload;
    try {
      payload = await this.jwt.verifyAsync<RefreshTokenPayload>(refreshToken);
    } catch {
      throw new UnauthorizedException('Invalid refresh token');
    }
    if (payload.type !== 'refresh') throw new UnauthorizedException('Invalid refresh token');
    if (payload.v !== this.tokenVersion(payload.sub))
      throw new UnauthorizedException('Invalid refresh token');

    const user = await this.users.findById(payload.sub);
    if (!user) throw new UnauthorizedException('Invalid refresh token');

    const accessPayload: AccessTokenPayload = { sub: user.id, email: user.email, type: 'access' };
    return this.jwt.signAsync(accessPayload, { expiresIn: ACCESS_TOKEN_TTL });
  }

  // Best-effort: an invalid/missing/already-expired refresh token just means
  // there's nothing to revoke — logout must still succeed either way.
  async revokeByRefreshToken(refreshToken: string | undefined): Promise<void> {
    if (!refreshToken) return;
    try {
      const payload = await this.jwt.verifyAsync<RefreshTokenPayload>(refreshToken);
      this.revokeRefreshTokens(payload.sub);
    } catch {
      // Nothing to revoke.
    }
  }

  async me(userId: string): Promise<AuthUserResponse> {
    const user = await this.users.findById(userId);
    if (!user) throw new UnauthorizedException('Invalid session');
    return toAuthUser(user);
  }

  async updateProfile(userId: string, dto: UpdateProfileDto): Promise<AuthUserResponse> {
    const user = await this.users.findById(userId);
    if (!user) throw new UnauthorizedException('Invalid session');

    if (dto.email && dto.email.toLowerCase() !== user.email) {
      const existing = await this.users.findByEmail(dto.email);
      if (existing) throw new ConflictException('Email already registered');
    }

    if (dto.newPassword) {
      if (user.passwordHash) {
        if (!dto.currentPassword) {
          throw new BadRequestException('Current password is required to set a new password');
        }
        const valid = await bcrypt.compare(dto.currentPassword, user.passwordHash);
        if (!valid) throw new BadRequestException('Current password is incorrect');
      }
      const passwordHash = await bcrypt.hash(dto.newPassword, BCRYPT_ROUNDS);
      await this.users.updatePassword(userId, passwordHash);
      this.revokeRefreshTokens(userId);
    }

    await this.users.updateProfile(userId, {
      name: dto.name,
      email: dto.email,
      affiliation: dto.affiliation,
    });

    const updated = await this.users.findById(userId);
    // A changed address is unverified until its new owner confirms it (needed for the next login).
    if (updated && !updated.emailVerified) await this.sendVerification(updated.id, updated.email);
    return toAuthUser(updated!);
  }
}

function toAuthUser(user: User): AuthUserResponse {
  return { id: user.id, email: user.email, name: user.name, affiliation: user.affiliation };
}
