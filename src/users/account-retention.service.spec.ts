import { Logger } from '@nestjs/common';
import { AccountRetentionService, UNVERIFIED_RETENTION_MS } from './account-retention.service';
import type { UsersService } from './users.service';

describe('AccountRetentionService', () => {
  const users = { deleteUnverifiedBefore: jest.fn() };
  const service = new AccountRetentionService(users as unknown as UsersService);
  let log: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(() => {
    users.deleteUnverifiedBefore.mockReset();
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  it('purges with a cutoff 30 days back and logs only when something was deleted', async () => {
    const now = Date.parse('2026-12-16T00:00:00Z');
    users.deleteUnverifiedBefore.mockResolvedValue(0);
    await service.purge(now);
    expect(users.deleteUnverifiedBefore).toHaveBeenCalledWith(
      new Date(now - UNVERIFIED_RETENTION_MS),
    );
    expect(log).not.toHaveBeenCalled();

    users.deleteUnverifiedBefore.mockResolvedValue(3);
    await service.purge(now);
    expect(log).toHaveBeenCalledWith('Deleted 3 unverified account(s) older than 30 days');
  });

  it('logs a failure instead of throwing', async () => {
    users.deleteUnverifiedBefore.mockRejectedValue(new Error('db down'));
    await expect(service.purge()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalled();
  });

  it('runs once at startup, then every 24 h until the module is destroyed', () => {
    jest.useFakeTimers();
    users.deleteUnverifiedBefore.mockResolvedValue(0);
    service.onApplicationBootstrap();
    expect(users.deleteUnverifiedBefore).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(users.deleteUnverifiedBefore).toHaveBeenCalledTimes(2);
    service.onModuleDestroy();
    jest.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(users.deleteUnverifiedBefore).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });
});
