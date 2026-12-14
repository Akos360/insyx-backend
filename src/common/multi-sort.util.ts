import { BadRequestException } from '@nestjs/common';

export type SortSpec = { key: string; dir: 'ASC' | 'DESC' };

const MAX_SORT_KEYS = 4;

// For a DTO's @Matches(): "key1,key2,..." with up to `max` keys from `keys`.
export function multiSortKeyPattern(keys: readonly string[], max = MAX_SORT_KEYS): RegExp {
  const alt = keys.join('|');
  return new RegExp(`^(${alt})(,(${alt})){0,${max - 1}}$`);
}

// For a DTO's @Matches() on sortDir: "asc,desc,..." with up to `max` entries.
export function multiSortDirPattern(max = MAX_SORT_KEYS): RegExp {
  return new RegExp(`^(asc|desc)(,(asc|desc)){0,${max - 1}}$`);
}

// sortDir[i] applies to sortBy[i]. Only `columnMap` keys are accepted: this is the actual
// injection defense, with the DTO regex as a second layer.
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

// `tiebreaker` is a unique key: without it, rows with equal values come back in no fixed order
// and OFFSET paging can repeat or skip rows.
export function orderByClause(
  specs: SortSpec[],
  columnMap: Record<string, string>,
  tiebreaker: string,
): string {
  return [...specs.map((s) => `${columnMap[s.key]} ${s.dir}`), tiebreaker].join(', ');
}

// In-memory comparator for values computed after the query (e.g. h-index).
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
