import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';

// For an entity's embedded sub-lists (an institution's works/authors, an
// author's papers) — these were previously capped at a fixed 200 (or fully
// unbounded) with no way for the client to page through the rest. A lower
// ceiling than WorksQueryDto's own 10000: nothing here has a CSV "export
// all" use case to size for.
export class PaginationQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}
