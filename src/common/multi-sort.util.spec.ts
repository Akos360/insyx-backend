import { BadRequestException } from '@nestjs/common';
import {
  multiSortKeyPattern,
  multiSortDirPattern,
  parseSortSpecs,
  orderByClause,
  compareBySpecs,
} from './multi-sort.util';

describe('multiSortKeyPattern', () => {
  const pattern = multiSortKeyPattern(['a', 'b', 'c'] as const, 4);

  it.each(['a', 'b,c', 'a,b,c', 'c,c,a'])('matches a valid comma list: %s', (value) => {
    expect(pattern.test(value)).toBe(true);
  });

  it.each(['', 'd', 'a,d', 'a,', ',a', 'a,b,c,a,b'])('rejects an invalid list: %s', (value) => {
    expect(pattern.test(value)).toBe(false);
  });
});

describe('multiSortDirPattern', () => {
  const pattern = multiSortDirPattern(4);

  it.each(['asc', 'desc', 'asc,desc', 'desc,desc,asc'])('matches: %s', (value) => {
    expect(pattern.test(value)).toBe(true);
  });

  it.each(['', 'up', 'asc,up', 'asc,desc,asc,desc,asc'])('rejects: %s', (value) => {
    expect(pattern.test(value)).toBe(false);
  });
});

describe('parseSortSpecs', () => {
  const columnMap = { name: 'display_name', count: 'works_count' };

  it('defaults to the fallback key, DESC, when nothing is given', () => {
    expect(parseSortSpecs(undefined, undefined, columnMap, 'count')).toEqual([
      { key: 'count', dir: 'DESC' },
    ]);
  });

  it('parses a single key/dir pair', () => {
    expect(parseSortSpecs('name', 'asc', columnMap, 'count')).toEqual([
      { key: 'name', dir: 'ASC' },
    ]);
  });

  it('parses multiple comma-separated keys, pairing sortDir positionally', () => {
    expect(parseSortSpecs('name,count', 'asc,desc', columnMap, 'count')).toEqual([
      { key: 'name', dir: 'ASC' },
      { key: 'count', dir: 'DESC' },
    ]);
  });

  it('defaults a missing positional dir to DESC', () => {
    expect(parseSortSpecs('name,count', 'asc', columnMap, 'count')).toEqual([
      { key: 'name', dir: 'ASC' },
      { key: 'count', dir: 'DESC' },
    ]);
  });

  it('caps at `max` keys, silently dropping the rest', () => {
    expect(
      parseSortSpecs('name,count,name,count,name', undefined, columnMap, 'count', 2),
    ).toHaveLength(2);
  });

  it('rejects a key outside the column map', () => {
    expect(() => parseSortSpecs('nope', undefined, columnMap, 'count')).toThrow(
      BadRequestException,
    );
  });
});

describe('orderByClause', () => {
  it('renders validated specs into a SQL fragment', () => {
    const columnMap = { name: 'display_name', count: 'works_count' };
    const specs = parseSortSpecs('name,count', 'asc,desc', columnMap, 'count');
    expect(orderByClause(specs, columnMap, 'id')).toBe('display_name ASC, works_count DESC, id');
  });
});

describe('compareBySpecs', () => {
  type Row = { name: string; count: number };
  const rows: Row[] = [
    { name: 'Beta', count: 5 },
    { name: 'Alpha', count: 5 },
    { name: 'Gamma', count: 10 },
  ];
  const accessors = {
    name: (r: Row) => r.name,
    count: (r: Row) => r.count,
  };

  it('sorts by the primary key first', () => {
    const specs = [{ key: 'count', dir: 'DESC' as const }];
    expect([...rows].sort(compareBySpecs(specs, accessors)).map((r) => r.name)).toEqual([
      'Gamma',
      'Beta',
      'Alpha',
    ]);
  });

  it('breaks ties using the secondary key', () => {
    const specs = [
      { key: 'count', dir: 'DESC' as const },
      { key: 'name', dir: 'ASC' as const },
    ];
    expect([...rows].sort(compareBySpecs(specs, accessors)).map((r) => r.name)).toEqual([
      'Gamma',
      'Alpha',
      'Beta',
    ]);
  });
});
