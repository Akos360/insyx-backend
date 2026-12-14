import { Module } from '@nestjs/common';
import { CacheModule } from '@nestjs/cache-manager';
import { DatabaseModule } from '../database/database.module';
import { AuthModule } from '../auth/auth.module';
import { LruMap } from '../common/lru-map';
import { WorksController } from './works.controller';
import { WorksService } from './works.service';
import { WorksCacheInterceptor } from './works-cache.interceptor';

// In-memory response cache keyed by path + query. One process, so no Redis; swap the store if scaled out.
const RESPONSE_CACHE_TTL_MS = 5 * 60 * 1000;

// LruMap caps entries; TTL-only eviction would grow with every search/filter/sort combination.
// shortcut: bounded by entry count, not bytes; cap response size if memory becomes a problem.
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
