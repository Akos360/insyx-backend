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

const SORT_BY = ['title', 'authors', 'publicationYear', 'field', 'citedByCount'] as const;
export type WorksSortBy = (typeof SORT_BY)[number];

// @Type(() => Boolean) would coerce any non-empty string, including "false", to true.
function toBoolean({ value }: { value: unknown }): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  return value === 'true' || value === '1';
}

export class WorksQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1800)
  @Max(2200)
  year?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1800)
  @Max(2200)
  yearFrom?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1800)
  @Max(2200)
  yearTo?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  domain?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  field?: string;

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  is_oa?: boolean;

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

  // Comma-separated for multi-column sort, e.g. "field,citedByCount" with
  // sortDir "asc,desc" — positionally paired. Up to 4 keys.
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
