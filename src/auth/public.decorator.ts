import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC = 'isPublic';

// Opts one route out of a controller-wide AuthGuard.
export const Public = () => SetMetadata(IS_PUBLIC, true);
