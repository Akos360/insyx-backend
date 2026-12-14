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
import { toBoolean } from '../../common/to-boolean.util';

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

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  scholarly?: boolean;

  // "YYYY-YYYY,..." buckets for the type-period chart. Only the shape is checked here; the rest in the service.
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
