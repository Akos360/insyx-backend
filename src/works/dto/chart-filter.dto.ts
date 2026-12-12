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

function toBoolean({ value }: { value: unknown }): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  return value === 'true' || value === '1';
}

export class ChartFilterDto {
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

  // "YYYY-YYYY,YYYY-YYYY,..." — custom period buckets for the type-period
  // chart (see WorksService.typePeriodStats). Shape is checked here; ascending
  // order, year bounds, and the 12-range cap are checked in the service.
  @IsOptional()
  @IsString()
  @MaxLength(150)
  @Matches(/^\d{4}-\d{4}(,\d{4}-\d{4}){0,11}$/)
  periods?: string;
}

export class ScatterQueryDto extends ChartFilterDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2000)
  limit?: number;
}
