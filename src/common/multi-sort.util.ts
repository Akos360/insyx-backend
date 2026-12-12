import { BadRequestException } from '@nestjs/common';

export type SortSpec = { key: string; dir: 'ASC' | 'DESC' };

const MAX_SORT_KEYS = 4;

/** Regex matching "key1,key2,..." (up to `max` keys) where each key is one of `keys` — for a DTO's @Matches(). */
export function multiSortKeyPattern(keys: readonly string[], max = MAX_SORT_KEYS): RegExp {
  const alt = keys.join('|');
  return new RegExp(`^(${alt})(,(${alt})){0,${max - 1}}$`);
}

/** "asc,desc,..." (up to `max`) — for a DTO's @Matches() on the matching sortDir field. */
export function multiSortDirPattern(max = MAX_SORT_KEYS): RegExp {
  return new RegExp(`^(asc|desc)(,(asc|desc)){0,${max - 1}}$`);
}

/**
 * Parses comma-separated sortBy/sortDir query params into validated (key, dir) pairs,
 * positionally paired (sortDir[i] applies to sortBy[i]) and capped at `max` keys.
 * `columnMap`'s keys are the only values `sortBy` may name — this is the actual
 * injection defense, matching the DTO's regex (defense in depth, same reasoning
 * as the rest of this codebase's SQL-building).
 */
export function parseSortSpecs(
  sortBy: string | undefined,
  sortDir: string | undefined,
  columnMap: Record<string, string>,
  defaultKey: string,
  max = MAX_SORT_KEYS,
): SortSpec[] {
  const keys = (sortBy ? sortBy.split(',') : [defaultKey]).slice(0, max);
  const dirs = sortDir ? sortDir.split(',') : [];
  return keys.map((key, i) => {
    if (!(key in columnMap)) {
      throw new BadRequestException(`unknown sort key: ${key}`);
    }
    return { key, dir: dirs[i] === 'asc' ? ('ASC' as const) : ('DESC' as const) };
  });
}

/** Renders validated SortSpecs into a ready-to-interpolate "col1 DIR, col2 DIR, ..., tiebreaker" ORDER BY fragment.
 * `tiebreaker` is the row's unique key: without it, rows with equal sort values
 * (e.g. thousands of works with 0 citations) come back in no fixed order, so
 * OFFSET paging can repeat or skip rows between pages. */
export function orderByClause(
  specs: SortSpec[],
  columnMap: Record<string, string>,
  tiebreaker: string,
): string {
  return [...specs.map((s) => `${columnMap[s.key]} ${s.dir}`), tiebreaker].join(', ');
}

/** Builds a JS comparator from SortSpecs for cases that can't be sorted in SQL
 * (e.g. a value computed after the query, like h-index) — `accessors` maps the
 * same sort keys to a function reading that field off a result row. */
export function compareBySpecs<T>(
  specs: SortSpec[],
  accessors: Record<string, (row: T) => string | number>,
) {
  return (a: T, b: T): number => {
    for (const spec of specs) {
      const accessor = accessors[spec.key];
      if (!accessor) continue;
      const av = accessor(a);
      const bv = accessor(b);
      if (av < bv) return spec.dir === 'ASC' ? -1 : 1;
      if (av > bv) return spec.dir === 'ASC' ? 1 : -1;
    }
    return 0;
  };
}
