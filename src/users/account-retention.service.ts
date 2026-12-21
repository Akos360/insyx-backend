import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { UsersService } from './users.service';

const DAY_MS = 24 * 60 * 60 * 1000;
export const UNVERIFIED_RETENTION_MS = 30 * DAY_MS;

// Deletes accounts whose email was never confirmed within 30 days; at startup, then daily.
@Injectable()
export class AccountRetentionService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AccountRetentionService.name);
  private timer?: NodeJS.Timeout;

  constructor(private readonly users: UsersService) {}

  onApplicationBootstrap(): void {
    void this.purge();
    // unref: the timer alone must not keep the process (or a test run) alive.
    this.timer = setInterval(() => void this.purge(), DAY_MS).unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  async purge(now = Date.now()): Promise<void> {
    try {
      const deleted = await this.users.deleteUnverifiedBefore(
        new Date(now - UNVERIFIED_RETENTION_MS),
      );
      if (deleted > 0)
        this.logger.log(`Deleted ${deleted} unverified account(s) older than 30 days`);
    } catch (error) {
      this.logger.error('Unverified account cleanup failed', error);
    }
  }
}
