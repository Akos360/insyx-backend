import * as bcrypt from 'bcryptjs';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, LessThan, QueryFailedError, Repository } from 'typeorm';
import { Research } from '../research/research.entity';
import type { UpdateUserDto } from './dto/update-user.dto';
import { User } from './user.entity';

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User)
    private readonly users: Repository<User>,
    @InjectRepository(Research)
    private readonly researches: Repository<Research>,
  ) {}

  findByEmail(email: string): Promise<User | null> {
    return this.users.findOneBy({ email: email.trim().toLowerCase() });
  }

  findById(id: string): Promise<User | null> {
    return this.users.findOneBy({ id });
  }

  create(email: string, passwordHash: string, name?: string): Promise<User> {
    const user = this.users.create({
      email: email.trim().toLowerCase(),
      passwordHash,
      name: name ?? null,
      // RegisterDto only lets a request through with acceptTerms === true.
      termsAcceptedAt: new Date(),
    });
    return this.save(user);
  }

  findByGoogleId(googleId: string): Promise<User | null> {
    return this.users.findOneBy({ googleId });
  }

  createFromGoogle(email: string, googleId: string): Promise<User> {
    const user = this.users.create({
      email: email.trim().toLowerCase(),
      passwordHash: null,
      googleId,
      emailVerified: true,
      // AuthService only creates a Google account with acceptTerms === true.
      termsAcceptedAt: new Date(),
    });
    return this.save(user);
  }

  async linkGoogleId(userId: string, googleId: string): Promise<void> {
    await this.users.update({ id: userId }, { googleId, emailVerified: true });
  }

  async setResetToken(userId: string, tokenHash: string, expiresAt: Date): Promise<void> {
    await this.users.update(
      { id: userId },
      { resetTokenHash: tokenHash, resetTokenExpiresAt: expiresAt },
    );
  }

  async setVerifyToken(userId: string, tokenHash: string, expiresAt: Date): Promise<void> {
    await this.users.update(
      { id: userId },
      { verifyTokenHash: tokenHash, verifyTokenExpiresAt: expiresAt },
    );
  }

  findByVerifyTokenHash(tokenHash: string): Promise<User | null> {
    return this.users.findOneBy({ verifyTokenHash: tokenHash });
  }

  async markEmailVerified(userId: string): Promise<void> {
    await this.users.update(
      { id: userId },
      { emailVerified: true, verifyTokenHash: null, verifyTokenExpiresAt: null },
    );
  }

  findByResetTokenHash(tokenHash: string): Promise<User | null> {
    return this.users.findOneBy({ resetTokenHash: tokenHash });
  }

  async clearResetToken(userId: string): Promise<void> {
    await this.users.update({ id: userId }, { resetTokenHash: null, resetTokenExpiresAt: null });
  }

  async updatePassword(userId: string, passwordHash: string | null): Promise<void> {
    await this.users.update({ id: userId }, { passwordHash });
  }

  async updateProfile(userId: string, updates: UpdateUserDto): Promise<void> {
    const patch: Partial<
      Pick<User, 'name' | 'email' | 'affiliation' | 'avatarUrl' | 'emailVerified'>
    > = {};
    if (updates.name !== undefined) patch.name = updates.name;
    if (updates.affiliation !== undefined) patch.affiliation = updates.affiliation;
    if (updates.avatarUrl !== undefined) patch.avatarUrl = updates.avatarUrl;
    if (updates.email !== undefined) {
      patch.email = updates.email.trim().toLowerCase();
      const current = await this.findById(userId);
      if (current && patch.email !== current.email) patch.emailVerified = false;
    }
    if (Object.keys(patch).length === 0) return;

    try {
      await this.users.update({ id: userId }, patch);
    } catch (error) {
      this.rethrowDatabaseError(error);
    }
  }

  async getProfile(userId: string) {
    const user = await this.findById(userId);
    if (!user) throw new NotFoundException('User not found');
    // Explicit response projection: never expose credentials or Google identifiers.
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      affiliation: user.affiliation,
      avatarUrl: user.avatarUrl,
      emailVerified: user.emailVerified,
      lastLoginAt: user.lastLoginAt,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };
  }

  async updateSelf(userId: string, input: UpdateUserDto) {
    if (
      [input.email, input.name, input.affiliation, input.avatarUrl].every(
        (value) => value === undefined,
      )
    ) {
      throw new BadRequestException('At least one profile field is required');
    }
    await this.getProfile(userId);
    await this.updateProfile(userId, input);
    return this.getProfile(userId);
  }

  // GDPR export: explicit projection, never credentials, token hashes or the token version.
  async exportData(userId: string) {
    const user = await this.findById(userId);
    if (!user) throw new NotFoundException('User not found');
    const researches = await this.researches.find({
      where: { userId },
      relations: { items: true, shares: { user: true } },
      order: { createdAt: 'ASC' },
    });
    return {
      exportedAt: new Date(),
      account: {
        id: user.id,
        email: user.email,
        name: user.name,
        affiliation: user.affiliation,
        avatarUrl: user.avatarUrl,
        emailVerified: user.emailVerified,
        googleLinked: user.googleId !== null,
        termsAcceptedAt: user.termsAcceptedAt,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      },
      researches: researches.map((r) => ({
        id: r.id,
        name: r.name,
        description: r.description,
        notes: r.notes,
        filters: r.filters,
        frozenAt: r.frozenAt,
        frozenIds: r.frozenIds,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        items: (r.items ?? []).map((i) => ({
          kind: i.kind,
          refId: i.refId,
          label: i.label,
          note: i.note,
          addedAt: i.addedAt,
        })),
        sharedWith: (r.shares ?? []).flatMap((s) => (s.user ? [s.user.email] : [])),
      })),
    };
  }

  // Never-confirmed password signups past the cutoff; research, items and shares cascade.
  // updatedAt too: an email change resets verification, so it restarts the clock for that account.
  async deleteUnverifiedBefore(cutoff: Date): Promise<number> {
    const result = await this.users.delete({
      emailVerified: false,
      googleId: IsNull(),
      createdAt: LessThan(cutoff),
      updatedAt: LessThan(cutoff),
    });
    return result.affected ?? 0;
  }

  async incrementTokenVersion(userId: string): Promise<void> {
    await this.users.increment({ id: userId }, 'tokenVersion', 1);
  }

  // Confirmation is the password, or the email for a Google-only account.
  async removeConfirmed(
    userId: string,
    confirm: { password?: string; email?: string },
  ): Promise<void> {
    const user = await this.findById(userId);
    if (!user) throw new NotFoundException('User not found');
    if (user.passwordHash) {
      if (!confirm.password || !(await bcrypt.compare(confirm.password, user.passwordHash))) {
        throw new BadRequestException('Password is incorrect');
      }
    } else if (confirm.email?.trim().toLowerCase() !== user.email) {
      throw new BadRequestException('Type your email address to confirm');
    }
    // Research, items and shares go with it (ON DELETE CASCADE).
    await this.remove(userId);
  }

  async remove(userId: string): Promise<void> {
    const result = await this.users.delete({ id: userId });
    if (!result.affected) throw new NotFoundException('User not found');
  }

  private async save(user: User): Promise<User> {
    try {
      return await this.users.save(user);
    } catch (error) {
      return this.rethrowDatabaseError(error);
    }
  }

  private rethrowDatabaseError(error: unknown): never {
    if (
      error instanceof QueryFailedError &&
      (error.driverError as { code?: string }).code === '23505'
    ) {
      throw new ConflictException('An account with this email or Google identity already exists');
    }
    throw error;
  }
}
