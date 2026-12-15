import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { API_PREFIX } from '../common/api-version';
import { WorksService } from './works.service';

// Re-warm before the warmed entries expire, so the default pages never hit a cold Trino query.
export const WARM_INTERVAL_MS = 60 * 60 * 1000;
const WARM_TTL_MS = 2 * WARM_INTERVAL_MS;

// Pre-fills the response cache for the unfiltered requests every visitor makes (default charts,
// filter lists, globe layers). Keys must match the request URL the interceptor caches by.
@Injectable()
export class WorksCacheWarmer implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(WorksCacheWarmer.name);
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly works: WorksService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  private entries(): [string, () => Promise<unknown>][] {
    const w = this.works;
    return [
      ['stats/topic-trends', () => w.topicTrends({})],
      ['stats/emerging-topics', () => w.emergingTopics({})],
      ['stats/by-year', () => w.statsByYear({})],
      ['stats/oa-ratio', () => w.oaRatioByYear({})],
      ['stats/by-country', () => w.statsByCountry({})],
      ['stats/apc-citations', () => w.citationsByApcBand({})],
      ['stats/by-type', () => w.statsByType({})],
      ['stats/type-period', () => w.typePeriodStats({})],
      ['stats/apc', () => w.apcByPublisher({})],
      ['stats/scatter?limit=500', () => w.scatterSample({}, 500)],
      ['fields', () => w.fields()],
      ['domains', () => w.domains()],
      ['institutions/map', () => w.institutionsMap()],
      ['institutions/by-country', () => w.institutionsByCountry()],
      ['collaborations/countries?limit=200', () => w.countryCollaborations(200)],
      ['authors/countries', () => w.authorCountries()],
    ];
  }

  onApplicationBootstrap() {
    void this.warm();
    this.timer = setInterval(() => void this.warm(), WARM_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  // Sequential: the Trino clients are shared with live requests, so warming shouldn't hog them.
  async warm(): Promise<void> {
    let failed = 0;
    for (const [path, load] of this.entries()) {
      try {
        await this.cache.set(`/${API_PREFIX}/works/${path}`, await load(), WARM_TTL_MS);
      } catch (e) {
        failed++;
        this.logger.warn(`Cache warm failed for ${path}: ${(e as Error).message}`);
      }
    }
    if (failed === 0) this.logger.log('Response cache warmed');
  }
}
