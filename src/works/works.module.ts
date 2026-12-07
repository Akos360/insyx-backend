import { Module } from '@nestjs/common';
import { CacheModule } from '@nestjs/cache-manager';
import { DatabaseModule } from '../database/database.module';
import { AuthModule } from '../auth/auth.module';
import { LruMap } from '../common/lru-map';
import { WorksController } from './works.controller';
import { WorksService } from './works.service';
import { WorksCacheInterceptor } from './works-cache.interceptor';

// In-memory response cache for the Trino-backed GET endpoints below — same
// identical request (same path + query string) within the TTL is served
// without hitting Trino again, independent of each visitor's own browser
// cache. A single process on one desktop-as-server deployment (see
// notes/todo.txt), so no external cache store (Redis) is needed; swap the
// store here later if this ever needs to run as more than one instance.
const RESPONSE_CACHE_TTL_MS = 5 * 60 * 1000;

// Cache key is the full path+query string, so free-text search/filter/sort
// combinations each get their own entry — with TTL-only eviction that grows
// without bound under varied real traffic. Caps total entries via LruMap
// (cache-manager v7 silently ignores a plain `max` option).
// shortcut: bounded by entry count, not bytes; a few 10k-row responses can still
// weigh several MB each. Cap response size (limit) if memory becomes a problem.
const RESPONSE_CACHE_MAX_ENTRIES = 500;

@Module({
  imports: [
    DatabaseModule,
    AuthModule,
    CacheModule.register({
      ttl: RESPONSE_CACHE_TTL_MS,
      stores: new LruMap(RESPONSE_CACHE_MAX_ENTRIES),
    }),
  ],
  controllers: [WorksController],
  providers: [WorksService, WorksCacheInterceptor],
  exports: [WorksService],
})
export class WorksModule {}
