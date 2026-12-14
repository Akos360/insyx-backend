import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { multiSortDirPattern, multiSortKeyPattern } from '../../common/multi-sort.util';

const SORT_BY = ['name', 'worksCount', 'citedByCount', 'authorCount', 'country'] as const;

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

  // Mirrors WorksService.MAX_LIST_LIMIT.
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

  // Comma-separated, e.g. "country,worksCount" with sortDir "asc,desc". Up to 4 keys.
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
