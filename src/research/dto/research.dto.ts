import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import type { ResearchItemKind } from '../research.entity';

// The live filter half of a pool. Same limits as ChartFilterDto.
export class ResearchFiltersDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  domain?: string;

  @IsOptional()
  @IsInt()
  @Min(1800)
  @Max(2200)
  yearFrom?: number;

  @IsOptional()
  @IsInt()
  @Min(1800)
  @Max(2200)
  yearTo?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  field?: string;

  @IsOptional()
  @IsBoolean()
  is_oa?: boolean;

  @IsOptional()
  @IsBoolean()
  scholarly?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;
}

export class CreateResearchDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => ResearchFiltersDto)
  filters?: ResearchFiltersDto | null;
}

export class UpdateResearchDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(100_000)
  notes?: string | null;

  // Null clears the filter half (pool = hand-picked works only).
  @IsOptional()
  @ValidateNested()
  @Type(() => ResearchFiltersDto)
  filters?: ResearchFiltersDto | null;
}

const ITEM_KINDS: ResearchItemKind[] = ['work', 'author', 'institution'];

export class AddResearchItemDto {
  @IsIn(ITEM_KINDS)
  kind: ResearchItemKind;

  // Lakehouse ids (OpenAlex-style, e.g. W123 or a URL); escaped again before any SQL.
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  @Matches(/^[A-Za-z0-9_:/.-]+$/)
  refId: string;

  @IsString()
  @MinLength(1)
  @MaxLength(500)
  label: string;
}

export class UpdateResearchItemDto {
  @IsOptional()
  @IsString()
  @MaxLength(20_000)
  note?: string | null;
}

export class PoolWorksQueryDto {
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
}

export class ShareResearchDto {
  @IsEmail()
  @MaxLength(254)
  email: string;
}
