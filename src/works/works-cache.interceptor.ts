import { Injectable, ExecutionContext } from '@nestjs/common';
import { CacheInterceptor } from '@nestjs/cache-manager';
import type { Request } from 'express';

// Routes that must never be served from cache: /health always reflects the
// live Trino connection, and every /export streams a CSV via a
// manually-controlled Response (@Res()) that bypasses CacheInterceptor's
// normal response capture.
const UNCACHEABLE_PATH_SEGMENTS = [
  '/works/health',
  '/works/export',
  '/works/authors/export',
  '/works/institutions/export',
];

@Injectable()
export class WorksCacheInterceptor extends CacheInterceptor {
  protected override trackBy(
    context: ExecutionContext,
  ): Promise<string | undefined | null> | string | undefined | null {
    const request = context.switchToHttp().getRequest<Request>();
    // endsWith, not === — request.path includes main.ts's global API
    // prefix (e.g. /v1/works/health), which these segments deliberately
    // don't hardcode so the two can't drift apart.
    if (UNCACHEABLE_PATH_SEGMENTS.some((p) => request.path.endsWith(p))) {
      return undefined;
    }
    return super.trackBy(context);
  }
}
