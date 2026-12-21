import * as bcrypt from 'bcryptjs';
import { IsNull, LessThan, QueryFailedError, type Repository } from 'typeorm';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Research } from '../research/research.entity';
import { User } from './user.entity';
import { UsersService } from './users.service';

describe('UsersService', () => {
  let repo: {
    findOneBy: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
  };
  let researches: { find: jest.Mock };
  let service: UsersService;

  beforeEach(() => {
    repo = {
      findOneBy: jest.fn(),
      create: jest.fn((data) => data),
      save: jest.fn(async (entity) => ({
        id: 'generated-id',
        createdAt: new Date(),
        updatedAt: new Date(),
        ...entity,
      })),
      update: jest.fn(),
      delete: jest.fn(),
    };
    researches = { find: jest.fn().mockResolvedValue([]) };
    service = new UsersService(
      repo as unknown as Repository<User>,
      researches as unknown as Repository<Research>,
    );
  });

  it('findByEmail lower-cases the lookup email', async () => {
    await service.findByEmail('Person@Example.COM');
    expect(repo.findOneBy).toHaveBeenCalledWith({ email: 'person@example.com' });
  });

  it('create lower-cases the stored email', async () => {
    const user = await service.create('Person@Example.COM', 'hash');
    expect(repo.create).toHaveBeenCalledWith({
      email: 'person@example.com',
      passwordHash: 'hash',
      name: null,
      termsAcceptedAt: expect.any(Date),
    });
    expect(user.email).toBe('person@example.com');
  });

  it('create stores the registration name when given', async () => {
    await service.create('person@example.com', 'hash', 'Jane Doe');
    expect(repo.create).toHaveBeenCalledWith({
      email: 'person@example.com',
      passwordHash: 'hash',
      name: 'Jane Doe',
      termsAcceptedAt: expect.any(Date),
    });
  });

  it('findById looks up by raw id', async () => {
    await service.findById('user-1');
    expect(repo.findOneBy).toHaveBeenCalledWith({ id: 'user-1' });
  });

  describe('updateProfile', () => {
    it('lower-cases the email when updating both name and email', async () => {
      await service.updateProfile('user-1', { name: 'Jane Doe', email: 'Jane@Example.COM' });
      expect(repo.update).toHaveBeenCalledWith(
        { id: 'user-1' },
        { name: 'Jane Doe', email: 'jane@example.com' },
      );
    });

    it('only patches the fields that were provided', async () => {
      await service.updateProfile('user-1', { name: 'Jane Doe' });
      expect(repo.update).toHaveBeenCalledWith({ id: 'user-1' }, { name: 'Jane Doe' });
    });

    it('does nothing when no fields are provided', async () => {
      await service.updateProfile('user-1', {});
      expect(repo.update).not.toHaveBeenCalled();
    });
  });

  it('preserves the Google account creation contract and verified status', async () => {
    await service.createFromGoogle(' Person@Example.COM ', 'google-sub');
    expect(repo.create).toHaveBeenCalledWith({
      email: 'person@example.com',
      passwordHash: null,
      googleId: 'google-sub',
      emailVerified: true,
      termsAcceptedAt: expect.any(Date),
    });
  });

  it('never returns credentials or provider identifiers through profile APIs', async () => {
    repo.findOneBy.mockResolvedValue({
      id: 'user-1',
      email: 'person@example.com',
      passwordHash: 'secret',
      googleId: 'sub',
      resetTokenHash: 'token',
      resetTokenExpiresAt: new Date(),
    });
    const profile = await service.getProfile('user-1');
    expect(profile).not.toHaveProperty('passwordHash');
    expect(profile).not.toHaveProperty('googleId');
    expect(profile).not.toHaveProperty('resetTokenHash');
    expect(profile).not.toHaveProperty('resetTokenExpiresAt');
  });

  it('resets verification only when the normalized email actually changes', async () => {
    repo.findOneBy.mockResolvedValue({ email: 'old@example.com' });
    await service.updateProfile('user-1', { email: ' NEW@example.com ' });
    expect(repo.update).toHaveBeenCalledWith(
      { id: 'user-1' },
      { email: 'new@example.com', emailVerified: false },
    );
    repo.update.mockClear();
    await service.updateProfile('user-1', { email: ' OLD@example.com ' });
    expect(repo.update).toHaveBeenCalledWith({ id: 'user-1' }, { email: 'old@example.com' });
  });

  it('rejects empty self updates even when DTO properties exist with undefined values', async () => {
    await expect(
      service.updateSelf('user-1', { email: undefined, name: undefined, avatarUrl: undefined }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('clears avatars and ignores privileged fields in service profile updates', async () => {
    await service.updateProfile('user-1', { avatarUrl: null, googleId: 'spoofed' } as never);
    expect(repo.update).toHaveBeenCalledWith({ id: 'user-1' }, { avatarUrl: null });
  });

  it('returns 404 for missing profiles and deletion targets', async () => {
    repo.findOneBy.mockResolvedValue(null);
    await expect(service.getProfile('missing')).rejects.toBeInstanceOf(NotFoundException);
    repo.delete.mockResolvedValue({ affected: 0 });
    await expect(service.remove('missing')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('deletes by the session user id', async () => {
    repo.delete.mockResolvedValue({ affected: 1 });
    await service.remove('user-1');
    expect(repo.delete).toHaveBeenCalledWith({ id: 'user-1' });
  });

  it('deletes a password account only with its correct password', async () => {
    const passwordHash = await bcrypt.hash('right-password-1', 4);
    repo.findOneBy.mockResolvedValue({ id: 'user-1', email: 'a@example.com', passwordHash });
    repo.delete.mockResolvedValue({ affected: 1 });

    await expect(service.removeConfirmed('user-1', {})).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.removeConfirmed('user-1', { password: 'wrong-password-1' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.delete).not.toHaveBeenCalled();

    await service.removeConfirmed('user-1', { password: 'right-password-1' });
    expect(repo.delete).toHaveBeenCalledWith({ id: 'user-1' });
  });

  it('deletes a Google-only account only when its email is typed', async () => {
    repo.findOneBy.mockResolvedValue({ id: 'user-1', email: 'a@example.com', passwordHash: null });
    repo.delete.mockResolvedValue({ affected: 1 });

    await expect(
      service.removeConfirmed('user-1', { email: 'b@example.com' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.delete).not.toHaveBeenCalled();

    await service.removeConfirmed('user-1', { email: ' A@example.com ' });
    expect(repo.delete).toHaveBeenCalledWith({ id: 'user-1' });
  });

  it('maps uniqueness violations on inserts and updates to HTTP conflicts', async () => {
    const error = new QueryFailedError(
      'INSERT',
      [],
      Object.assign(new Error('duplicate'), { code: '23505' }),
    );
    repo.save.mockRejectedValue(error);
    await expect(service.create('person@example.com', 'hash')).rejects.toBeInstanceOf(
      ConflictException,
    );
    repo.update.mockRejectedValue(error);
    await expect(service.updateProfile('user-1', { name: 'Alex' })).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('deletes only never-verified password accounts older than the cutoff', async () => {
    const cutoff = new Date('2026-01-01T00:00:00Z');
    repo.delete.mockResolvedValue({ affected: 2 });
    await expect(service.deleteUnverifiedBefore(cutoff)).resolves.toBe(2);
    expect(repo.delete).toHaveBeenCalledWith({
      emailVerified: false,
      googleId: IsNull(),
      createdAt: LessThan(cutoff),
      updatedAt: LessThan(cutoff),
    });
    repo.delete.mockResolvedValue({});
    await expect(service.deleteUnverifiedBefore(cutoff)).resolves.toBe(0);
  });

  it('exportData loads only the owner researches and 404s for a missing user', async () => {
    repo.findOneBy.mockResolvedValue(null);
    await expect(service.exportData('gone')).rejects.toBeInstanceOf(NotFoundException);

    repo.findOneBy.mockResolvedValue({ id: 'user-1', googleId: null });
    const data = await service.exportData('user-1');
    expect(researches.find).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'user-1' } }),
    );
    expect(data.account.googleLinked).toBe(false);
    expect(data.researches).toEqual([]);
  });
});
