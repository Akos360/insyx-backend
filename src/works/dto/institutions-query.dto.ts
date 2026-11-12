import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { multiSortDirPattern, multiSortKeyPattern } from '../../common/multi-sort.util';

const SORT_BY = ['name', 'worksCount', 'citedByCount', 'authorCount', 'country'] as const;
export type InstitutionsSortBy = (typeof SORT_BY)[number];

export class InstitutionsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  country?: string;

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
  @Max(10000)
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;

  // Comma-separated for multi-column sort, e.g. "country,worksCount" with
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
