import { Injectable, ExecutionContext } from '@nestjs/common';
import { CacheInterceptor } from '@nestjs/cache-manager';
import type { Request } from 'express';

// Never cached: /health reflects the live connection; /export streams via @Res(), which bypasses capture.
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
    // endsWith: request.path includes the global API prefix (e.g. /v1/works/health).
    if (UNCACHEABLE_PATH_SEGMENTS.some((p) => request.path.endsWith(p))) {
      return undefined;
    }
    return super.trackBy(context);
  }
}
