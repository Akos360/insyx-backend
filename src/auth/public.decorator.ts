import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC = 'isPublic';

/** Opts one route out of a controller-wide AuthGuard (e.g. the health check). */
export const Public = () => SetMetadata(IS_PUBLIC, true);
