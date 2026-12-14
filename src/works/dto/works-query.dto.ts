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
import { toBoolean } from '../../common/to-boolean.util';

const SORT_BY = ['title', 'authors', 'publicationYear', 'field', 'citedByCount'] as const;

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

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  scholarly?: boolean;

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

  // Comma-separated, e.g. "field,citedByCount" with sortDir "asc,desc". Up to 4 keys.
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
