import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { multiSortDirPattern, multiSortKeyPattern } from '../../common/multi-sort.util';

const SORT_BY = ['displayName', 'worksCount', 'citedByCount', 'country', 'hIndex'] as const;
export type AuthorsSortBy = (typeof SORT_BY)[number];

function toBoolean({ value }: { value: unknown }): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  return value === 'true' || value === '1';
}

export class AuthorsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  country?: string;

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  hasOrcid?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  minWorks?: number;

  // 200 was too low for the "rows per page" UI's 1000/"All" options —
  // see WorksService.MAX_LIST_LIMIT, which this mirrors.
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;

  // Comma-separated for multi-column sort, e.g. "country,citedByCount" with
  // sortDir "asc,desc" — positionally paired. Up to 4 keys. "hIndex" takes a
  // different (more expensive) code path in WorksService.searchAuthors, since
  // it's a computed value, not a stored column — see that method's comment.
  @IsOptional()
  @IsString()
  @MaxLength(80)
  @Matches(multiSortKeyPattern(SORT_BY))
  sortBy?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  @Matches(multiSortDirPattern())
  sortDir?: string;
}
