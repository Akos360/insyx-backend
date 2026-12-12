import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { TrinoService } from '../database/trino.service';
import { MapQuery, maxCount, inBbox, emptyFC } from '../common/geo.util';
import { parseSortSpecs, orderByClause, compareBySpecs } from '../common/multi-sort.util';
import institutionCoords from './institution-coords.json';
import type { InstitutionCoords } from './institution-coords.util';
import { RefreshingCache } from '../common/refreshing-cache';

const LAKEHOUSE = 'iceberg.scisci';

// The lakehouse has no institution lat/long yet (flattened work exports carry
// none), so real OpenAlex locations come from institution-coords.json, filled
// by src/scripts/fetch-institution-coords.ts (rerun it after importing more
// works). A real `latitude`/`longitude` value in the DB always wins.
function knownCoords(institutionId: string): [number, number] | null {
  return (institutionCoords as unknown as InstitutionCoords)[institutionId] ?? null;
}

function withKnownCoords<
  T extends { id: string; latitude: number | null; longitude: number | null },
>(r: T): T {
  if (r.latitude !== null && r.longitude !== null) return r;
  const known = knownCoords(r.id);
  return known ? { ...r, latitude: known[0], longitude: known[1] } : r;
}

export interface WorkFilters {
  year?: number;
  yearFrom?: number;
  yearTo?: number;
  domain?: string;
  field?: string;
  is_oa?: boolean;
  search?: string;
  limit?: number;
  offset?: number;
  /** Comma-separated for multi-column sort, e.g. "field,citedByCount". */
  sortBy?: string;
  /** Comma-separated, positionally paired with sortBy, e.g. "asc,desc". */
  sortDir?: string;
  /**
   * A research's paper pool (see ResearchService). Internal only: never set it
   * from a request DTO; ValidationPipe's whitelist strips it from HTTP input.
   */
  pool?: WorkPool;
}

/** Hand-picked work ids plus an optional live filter definition; the pool is their union. */
export interface WorkPool {
  ids: string[];
  filters: WorkFilters | null;
}

/** Upper bound on hand-picked works per research, so the IN (...) list stays a sane query size. */
export const MAX_POOL_IDS = 5000;

export interface PoolInstitutionRow {
  id: string;
  name: string | null;
  country_code: string | null;
  latitude: number | null;
  longitude: number | null;
  paper_count: number;
  cited_by_count: number;
}

export interface Work {
  id: string;
  title: string;
  publication_year: number;
  domain: string;
  field: string;
  cited_by_count: number;
  authors: string;
  is_oa: boolean;
  source_name: string;
  /** Only set by findAll's search path — a snippet of the abstract around
   * the match, for when the search term hits the abstract but not the title
   * (so the title alone wouldn't show why this result matched). */
  matchSnippet?: string | null;
}

export interface WorksPage {
  items: Work[];
  total: number;
  limit: number;
  offset: number;
}

export interface Institution {
  id: string;
  name: string;
  country_code: string | null;
  latitude: number | null;
  longitude: number | null;
}

export interface WorkDetail {
  institutions: Institution[];
  id: string;
  doi: string | null;
  title: string;
  abstract: string | null;
  publication_year: number;
  publication_date: string | null;
  type: string | null;
  language: string | null;
  domain: string | null;
  field: string | null;
  subfield: string | null;
  primary_topic: string | null;
  keywords: string | null;
  cited_by_count: number;
  referenced_works_count: number | null;
  is_oa: boolean;
  oa_url: string | null;
  pdf_url: string | null;
  license: string | null;
  source_name: string | null;
  source_type: string | null;
  num_authors: number | null;
  apc_usd: number | null;
  authors: string | null;
}

const SORTABLE_COLUMNS = {
  title: 'title',
  authors: 'authors',
  publicationYear: 'publication_year',
  field: 'field_name',
  citedByCount: 'cited_by_count',
} as const;

export interface YearStat {
  publication_year: number;
  paper_count: number;
  avg_citations: number;
  total_citations: number;
}

function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

// Both `authors` and `institutions` have corrupted country_code rows: an
// OpenAlex institution id got concatenated onto the real code (e.g.
// "CNI19820366" — verified against institutions.institution_id = 'I19820366',
// "Chinese Academy of Sciences", confirming "CN" is the real code), or the
// column holds something else entirely (an institution type like
// "education", a bare institution id with no country prefix, a department
// name in French). `{2}` (not `{2,3}`) matters: a greedy {2,3} on
// "CNI19820366" would consume the leaked "I" too ("CNI", not "CN"), and this
// corpus has no genuine 3-letter codes to lose by not trying. Anything that
// doesn't start with exactly 2 uppercase letters becomes NULL rather than
// showing garbage — there's nothing reliable to recover from those.
function cleanCountryExpr(column: string): string {
  return `regexp_extract(${column}, '^([A-Z]{2})', 1)`;
}

// Some rows in `works` aren't papers at all — OpenAlex indexed individual data
// files, images, and specimen/accession codes as standalone "works" during
// import (confirmed via direct title sampling: e.g. "zprob1.csv", a bare
// spreadsheet filename, or "SH105761.07FU", a museum specimen accession code).
// `type` alone can't be used to exclude them: some are mislabeled 'article'
// (e.g. "Supplementary document for <real paper> - <id>.pdf" is itself typed
// 'article' even though it's a supplementary attachment, not the paper).
// Title-suffix matching is the more reliable signal, in two tiers:
//  - JUNK_EXTENSIONS: suffixes only ever seen as real file extensions in this
//    corpus — excluded unconditionally.
//  - AMBIGUOUS_EXTENSIONS: suffixes that are also common endings of
//    legitimate article titles discussing a named technology (e.g. "...Based
//    on ASP.NET", "...and D3.js", "...Character.AI") — excluded only when
//    the whole title is a single whitespace-free token (e.g.
//    "NonlinearSolve.jl"), i.e. clearly a bare filename, not a sentence that
//    happens to end that way.
const JUNK_EXTENSIONS =
  'jpg|jpeg|png|gif|tif|tiff|bmp|json|zip|txt|tab|csv|wav|nc|docx|xlsx|dll|dm4|gz|xls|h5|bin|mp3|sav|rdata|xml|rtf|rar|mov|nef|avi|dta|mat|zarr|raf|sps|doc|epub|pdf|do|qm|fa';
const AMBIGUOUS_EXTENSIONS = 'net|com|org|ai|js|jl|model';

export function realWorkFilterExpr(column = 'title'): string {
  return `NOT (
    regexp_like(lower(${column}), '\\.(${JUNK_EXTENSIONS})$')
    OR regexp_like(${column}, '(?i)\\.[0-9]{2}fu$')
    OR (NOT regexp_like(${column}, '\\s') AND regexp_like(lower(${column}), '\\.(${AMBIGUOUS_EXTENSIONS})$'))
  )`;
}

// Recomputes each author's real (non-junk) paper count and total citations by
// joining through work_authors -> works with the same filter used everywhere
// else, instead of trusting authors.works_count/cited_by_count — those are
// precomputed from the raw (unfiltered) OpenAlex import and would otherwise
// show e.g. "34 works" for an author whose only "works" turn out to all be
// duplicate pipeline-output plot files. Expects the outer query to alias
// `authors` as `a`.
function authorRealStatsJoin(): string {
  return `
  LEFT JOIN (
    SELECT wa.author_id, COUNT(*) AS real_works_count, COALESCE(SUM(w.cited_by_count), 0) AS real_cited_by_count
    FROM ${LAKEHOUSE}.work_authors wa
    JOIN ${LAKEHOUSE}.works w ON w.id = wa.work_id
    WHERE ${realWorkFilterExpr('w.title')}
    GROUP BY wa.author_id
  ) agg ON agg.author_id = a.author_id`;
}

// Same idea for institutions: works_count/cited_by_count/author_count
// recomputed from real (non-junk) works only, instead of the precomputed
// institutions.works_count/cited_by_count columns. The inner DISTINCT dedupes
// work_institutions' (institution, work) pairs before aggregating — that table
// has one row per (work, author, institution), so summing cited_by_count
// without it would multiply a work's citations by its institution's co-author
// count. Expects the outer query to alias `institutions` as `i`.
function institutionRealStatsJoin(): string {
  return `
  LEFT JOIN (
    SELECT institution_id, COUNT(*) AS real_works_count, COALESCE(SUM(cited_by_count), 0) AS real_cited_by_count
    FROM (
      SELECT DISTINCT wi.institution_id, wi.work_id, w.cited_by_count
      FROM ${LAKEHOUSE}.work_institutions wi
      JOIN ${LAKEHOUSE}.works w ON w.id = wi.work_id
      WHERE ${realWorkFilterExpr('w.title')}
    ) dw
    GROUP BY institution_id
  ) wagg ON wagg.institution_id = i.institution_id
  LEFT JOIN (
    SELECT wi.institution_id, COUNT(DISTINCT wi.author_id) AS author_count
    FROM ${LAKEHOUSE}.work_institutions wi
    JOIN ${LAKEHOUSE}.works w ON w.id = wi.work_id
    WHERE ${realWorkFilterExpr('w.title')}
    GROUP BY wi.institution_id
  ) ac ON ac.institution_id = i.institution_id`;
}

const SNIPPET_RADIUS = 70;

// A window of text around the first match, so a result that only matched in
// the abstract (not the title, which is already shown) still shows why.
// null when the term isn't actually in the text (e.g. the match was in the
// title instead), so the frontend only renders a snippet line when relevant.
export function extractMatchSnippet(text: string | null | undefined, term: string): string | null {
  if (!text) return null;
  const idx = text.toLowerCase().indexOf(term.toLowerCase());
  if (idx === -1) return null;
  const start = Math.max(0, idx - SNIPPET_RADIUS);
  const end = Math.min(text.length, idx + term.length + SNIPPET_RADIUS);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end).trim()}${suffix}`;
}

const DEFAULT_PERIODS: [number, number][] = [
  [2012, 2015],
  [2016, 2019],
  [2020, 2023],
];

// `periods` is a validated "YYYY-YYYY,YYYY-YYYY,..." string from ChartFilterDto
// (its regex already guarantees the shape) — this only checks the semantics
// regex can't: ascending ranges, a sane year span, and a cap on count.
function parsePeriods(periods: string | undefined): [number, number][] {
  if (!periods) return DEFAULT_PERIODS;
  const ranges = periods.split(',').map((token): [number, number] => {
    const [from, to] = token.split('-').map(Number);
    return [from, to];
  });
  if (ranges.length > 12) {
    throw new BadRequestException('periods supports at most 12 ranges');
  }
  for (const [from, to] of ranges) {
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1800 || to > 2200 || from > to) {
      throw new BadRequestException(`invalid period range ${from}-${to}`);
    }
  }
  return ranges;
}

function buildPeriodCase(periods: [number, number][]): string {
  const whens = periods
    .map(([from, to], i) => `WHEN publication_year BETWEEN ${from} AND ${to} THEN ${i}`)
    .join('\n        ');
  return `CASE\n        ${whens}\n      END`;
}

// h is the largest h such that at least h papers each have at least h citations.
export function hIndex(citationCounts: number[]): number {
  const sorted = [...citationCounts].sort((a, b) => b - a);
  let h = 0;
  while (h < sorted.length && sorted[h] >= h + 1) {
    h += 1;
  }
  return h;
}

const EXPORT_ROW_CAP = 20_000;
const AUTHOR_EXPORT_ROW_CAP = 5_000;
// The institutions corpus is ~8k total, so this comfortably covers "export everything".
const INSTITUTION_EXPORT_ROW_CAP = 10_000;
// h-index/stats need every one of an author's papers, fetched unpaginated
// before slicing — a hard cap bounds that single query against a pathological
// author_id with an unusually large paper count.
const AUTHOR_PAPERS_CAP = 5_000;

function csvCell(value: string | number | null | undefined): string {
  let str = value === null || value === undefined ? '' : String(value);
  // Formula-injection guard: a title/name starting with =, +, -, or @ would
  // execute as a formula when the exported CSV is opened in Excel/Sheets.
  // A leading apostrophe forces it to be read as literal text instead —
  // Excel hides the apostrophe itself, so the displayed value is unchanged.
  if (/^[=+\-@]/.test(str)) {
    str = `'${str}`;
  }
  return /["\r\n,]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

// Page size cap for the three browsable lists (works/authors/institutions) —
// their own "page size" UI offers 50/100/250/1000/"All", where "All" sends
// this value. Institutions' corpus (~8k) fits under it entirely; works/authors
// (~100k each) don't — "All" there means "as many as render reasonably",
// not literally the whole corpus in one response.
const MAX_LIST_LIMIT = 1_000;

function boundedLimit(value: number | undefined, fallback = 20, max = 200): number {
  if (value === undefined || Number.isNaN(value)) {
    return fallback;
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new BadRequestException('limit must be a positive integer');
  }
  return Math.min(value, max);
}

function optionalYear(value: number | undefined, label = 'year'): number | undefined {
  if (value === undefined || Number.isNaN(value)) {
    return undefined;
  }
  if (!Number.isInteger(value) || value < 1800 || value > 2200) {
    throw new BadRequestException(`${label} must be an integer between 1800 and 2200`);
  }
  return value;
}

function boundedOffset(value: number | undefined): number {
  if (value === undefined || Number.isNaN(value)) {
    return 0;
  }
  if (!Number.isInteger(value) || value < 0) {
    throw new BadRequestException('offset must be a non-negative integer');
  }
  return value;
}

function buildWorkConditions(filters: WorkFilters): string[] {
  const conditions: string[] = [realWorkFilterExpr('title')];
  const year = optionalYear(filters.year);
  const yearFrom = optionalYear(filters.yearFrom, 'yearFrom');
  const yearTo = optionalYear(filters.yearTo, 'yearTo');

  if (year !== undefined) {
    conditions.push(`publication_year = ${year}`);
  }
  if (yearFrom !== undefined) {
    conditions.push(`publication_year >= ${yearFrom}`);
  }
  if (yearTo !== undefined) {
    conditions.push(`publication_year <= ${yearTo}`);
  }
  if (filters.domain !== undefined) {
    conditions.push(`domain = ${sqlString(filters.domain)}`);
  }
  if (filters.field !== undefined) {
    conditions.push(`field_name = ${sqlString(filters.field)}`);
  }
  if (filters.is_oa !== undefined) {
    conditions.push(`is_oa = ${filters.is_oa ? 'true' : 'false'}`);
  }
  if (filters.search) {
    const term = sqlString(`%${filters.search.trim()}%`);
    conditions.push(`(LOWER(title) LIKE LOWER(${term}) OR LOWER(abstract) LIKE LOWER(${term}))`);
  }
  if (filters.pool) {
    conditions.push(poolCondition(filters.pool));
  }
  return conditions;
}

/**
 * `(id IN (picked) OR (filter conditions))`: a work is in the pool if it was
 * picked by hand or matches the research's saved filters. Empty pool = FALSE.
 */
export function poolCondition(pool: WorkPool): string {
  const parts: string[] = [];
  const ids = pool.ids.slice(0, MAX_POOL_IDS);
  if (ids.length > 0) parts.push(`id IN (${ids.map(sqlString).join(', ')})`);
  if (pool.filters) {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { pool: _nested, ...own } = pool.filters;
    // [0] is the junk-title filter, already in the outer conditions.
    const filterConds = buildWorkConditions(own).slice(1);
    if (filterConds.length > 0) parts.push(`(${filterConds.join(' AND ')})`);
  }
  return parts.length > 0 ? `(${parts.join(' OR ')})` : 'FALSE';
}

// Author and institution lists are served from in-memory snapshots of the
// whole (small) entity tables with their real-works statistics: computing
// those aggregates per request took about 5 s (measured 2 Dec 2026), while
// filtering and sorting a few hundred thousand rows in memory is instant.
export interface AuthorRow {
  author_id: string;
  display_name: string;
  orcid: string | null;
  country_code: string | null;
  works_count: number;
  cited_by_count: number;
  hIndex: number;
}

/** Where a country's arcs start/end: the median location of its institutions. */
export function countryAnchors(
  rows: { country_code: string | null; latitude: number; longitude: number }[],
): Map<string, [number, number]> {
  const byCountry = new Map<string, { lat: number[]; lng: number[] }>();
  for (const r of rows) {
    if (!r.country_code) continue;
    const c = byCountry.get(r.country_code) ?? { lat: [], lng: [] };
    c.lat.push(r.latitude);
    c.lng.push(r.longitude);
    byCountry.set(r.country_code, c);
  }
  const median = (v: number[]) => {
    const s = [...v].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  // Median, not mean: one remote campus (Hawaii, Réunion) doesn't drag the anchor into the sea.
  return new Map([...byCountry].map(([cc, c]) => [cc, [median(c.lat), median(c.lng)]]));
}

export interface CountryCollaboration {
  a: string;
  b: string;
  paperCount: number;
  from: [number, number]; // [lng, lat]
  to: [number, number];
}

export interface InstitutionCollaborator {
  id: string;
  name: string;
  countryCode: string;
  paperCount: number;
  coordinates: [number, number]; // [lng, lat]
}

export interface InstitutionRow {
  id: string;
  name: string;
  country_code: string | null;
  works_count: number;
  cited_by_count: number;
  author_count: number;
  latitude: number | null;
  longitude: number | null;
}

interface AuthorFilter {
  search?: string;
  country?: string;
  hasOrcid?: boolean;
  minWorks?: number;
}
interface InstitutionFilter {
  search?: string;
  country?: string;
  minWorks?: number;
}

// Plain substring match (not SQL LIKE), so '%' and '_' in a search are literal.
function nameMatches(name: string | null, search: string | undefined): boolean {
  return !search || (name ?? '').toLowerCase().includes(search.trim().toLowerCase());
}

function filterAuthors(rows: AuthorRow[], f: AuthorFilter): AuthorRow[] {
  return rows.filter(
    (a) =>
      nameMatches(a.display_name, f.search) &&
      (!f.country || a.country_code === f.country) &&
      (f.hasOrcid === undefined || (a.orcid !== null) === f.hasOrcid) &&
      (f.minWorks === undefined || a.works_count >= f.minWorks),
  );
}

function filterInstitutions(rows: InstitutionRow[], f: InstitutionFilter): InstitutionRow[] {
  return rows.filter(
    (i) =>
      nameMatches(i.name, f.search) &&
      (!f.country || i.country_code === f.country) &&
      (f.minWorks === undefined || i.works_count >= f.minWorks),
  );
}

const AUTHOR_SORT_KEYS = {
  displayName: '',
  worksCount: '',
  citedByCount: '',
  country: '',
  hIndex: '',
};
const INSTITUTION_SORT_KEYS = {
  name: '',
  worksCount: '',
  citedByCount: '',
  authorCount: '',
  country: '',
};

function sortAuthors(rows: AuthorRow[], sortBy?: string, sortDir?: string): AuthorRow[] {
  const bySpecs = compareBySpecs<AuthorRow>(
    parseSortSpecs(sortBy, sortDir, AUTHOR_SORT_KEYS, 'worksCount'),
    {
      displayName: (a) => (a.display_name ?? '').toLowerCase(),
      worksCount: (a) => a.works_count,
      citedByCount: (a) => a.cited_by_count,
      country: (a) => a.country_code ?? '',
      hIndex: (a) => a.hIndex,
    },
  );
  // author_id breaks ties so pages never repeat or skip authors with equal values.
  return [...rows].sort(
    (a, b) => bySpecs(a, b) || (a.author_id < b.author_id ? -1 : a.author_id > b.author_id ? 1 : 0),
  );
}

function sortInstitutions(
  rows: InstitutionRow[],
  sortBy?: string,
  sortDir?: string,
): InstitutionRow[] {
  const bySpecs = compareBySpecs<InstitutionRow>(
    parseSortSpecs(sortBy, sortDir, INSTITUTION_SORT_KEYS, 'worksCount'),
    {
      name: (i) => (i.name ?? '').toLowerCase(),
      worksCount: (i) => i.works_count,
      citedByCount: (i) => i.cited_by_count,
      authorCount: (i) => i.author_count,
      country: (i) => i.country_code ?? '',
    },
  );
  return [...rows].sort((a, b) => bySpecs(a, b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// The lakehouse import is a batch job, not a live feed: 15 minutes only
// matters for picking up a re-import without restarting the backend.
const STATS_CACHE_TTL_MS = 15 * 60 * 1000;

// institutionsMap()'s cached, pre-scored institution list — see the comment
// on getScoredInstitutions() for why this exists.
interface ScoredInstitutionRow {
  id: string;
  name: string;
  country_code: string;
  latitude: number;
  longitude: number;
  rawScore: number;
  works_count: number;
  cited_by_count: number;
  author_count: number;
}

/** Upper bounds (USD, exclusive) of the APC bands; the last band is everything above. */
const APC_BANDS = [{ below: 500 }, { below: 1500 }, { below: 2500 }, { below: 3500 }];
const APC_BAND_LABELS = ['< $500', '$500–1,499', '$1,500–2,499', '$2,500–3,499', '≥ $3,500'];

@Injectable()
export class WorksService implements OnModuleInit {
  private readonly logger = new Logger(WorksService.name);
  private readonly authors = new RefreshingCache(
    () => this.loadAuthors(),
    STATS_CACHE_TTL_MS,
    (e) =>
      this.logger.error(
        'Refreshing the author statistics failed; serving the previous ones',
        e as Error,
      ),
  );
  private readonly institutions = new RefreshingCache(
    () => this.loadInstitutions(),
    STATS_CACHE_TTL_MS,
    (e) =>
      this.logger.error(
        'Refreshing the institution statistics failed; serving the previous ones',
        e as Error,
      ),
  );
  private scored: { source: InstitutionRow[]; rows: ScoredInstitutionRow[] } | null = null;
  // Country pairs with co-authored papers, strongest first; changes only on re-import.
  private readonly countryPairs = new RefreshingCache(
    () => this.loadCountryPairs(),
    STATS_CACHE_TTL_MS,
    (e) =>
      this.logger.error(
        'Refreshing country collaborations failed; serving the previous ones',
        e as Error,
      ),
  );

  constructor(private readonly trino: TrinoService) {}

  // Warm both snapshots at startup so the first visitor doesn't pay for them.
  // A failure here (e.g. Trino still starting) is retried on the first request.
  onModuleInit() {
    this.sortedAuthors() // loads the snapshot and prepares the default order
      .catch((e) => this.logger.warn(`Author statistics not warmed: ${(e as Error).message}`));
    this.institutions
      .get()
      .catch((e) => this.logger.warn(`Institution statistics not warmed: ${(e as Error).message}`));
  }

  // Sorting ~100k authors costs about half a second of CPU, so each sort order is
  // computed once per snapshot and reused; filtering a sorted list keeps its order.
  private sortedBySnapshot = new WeakMap<object, Map<string, unknown[]>>();

  private sortedOnce<T>(source: T[], key: string, sort: () => T[]): T[] {
    let orders = this.sortedBySnapshot.get(source);
    if (!orders) this.sortedBySnapshot.set(source, (orders = new Map<string, unknown[]>()));
    let rows = orders.get(key) as T[] | undefined;
    if (!rows) {
      rows = sort();
      if (orders.size >= 20) orders.clear(); // bounded: sort keys and directions are few
      orders.set(key, rows);
    }
    return rows;
  }

  private async sortedAuthors(sortBy?: string, sortDir?: string): Promise<AuthorRow[]> {
    const all = await this.authors.get();
    return this.sortedOnce(all, `${sortBy}|${sortDir}`, () => sortAuthors(all, sortBy, sortDir));
  }

  private async sortedInstitutions(sortBy?: string, sortDir?: string): Promise<InstitutionRow[]> {
    const all = await this.institutions.get();
    return this.sortedOnce(all, `${sortBy}|${sortDir}`, () =>
      sortInstitutions(all, sortBy, sortDir),
    );
  }

  health() {
    return this.trino.health();
  }

  async summary() {
    const rows = await this.trino.query(`
      SELECT
        (SELECT COUNT(*) FROM ${LAKEHOUSE}.works WHERE ${realWorkFilterExpr('title')}) AS works,
        (SELECT COUNT(*) FROM ${LAKEHOUSE}.authors)           AS authors,
        (SELECT COUNT(*) FROM ${LAKEHOUSE}.institutions)      AS institutions,
        (SELECT COUNT(*) FROM ${LAKEHOUSE}.citations)         AS citations,
        (SELECT COUNT(*) FROM ${LAKEHOUSE}.work_topics)       AS work_topics,
        (SELECT COUNT(*) FROM ${LAKEHOUSE}.provenance_events) AS provenance_events
    `);
    return rows[0] ?? {};
  }

  async findAll(filters: WorkFilters = {}): Promise<WorksPage> {
    const conditions = buildWorkConditions(filters);
    const limit = boundedLimit(filters.limit, 50, MAX_LIST_LIMIT);
    const offset = boundedOffset(filters.offset);
    const orderBy = orderByClause(
      parseSortSpecs(filters.sortBy, filters.sortDir, SORTABLE_COLUMNS, 'citedByCount'),
      SORTABLE_COLUMNS,
      'id',
    );
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    // Title is already shown (and highlighted) in the list as-is — the
    // abstract isn't, so a match found only there would otherwise be
    // invisible. Only fetched when actively searching.
    const searchTerm = filters.search?.trim();

    // Sequential, not Promise.all: concurrent queries on the shared TrinoService silently return empty rows.
    const items = await this.trino.query<Work & { abstract?: string | null }>(`
      SELECT
        id,
        title,
        publication_year,
        domain,
        field_name AS field,
        cited_by_count,
        authors,
        is_oa,
        source_name${searchTerm ? ',\n        abstract' : ''}
      FROM ${LAKEHOUSE}.works
      ${where}
      ORDER BY ${orderBy}
      OFFSET ${offset} LIMIT ${limit}
    `);
    const countRows = await this.trino.query<{ total: number }>(`
      SELECT COUNT(*) AS total FROM ${LAKEHOUSE}.works ${where}
    `);

    const itemsWithSnippet = items.map(({ abstract, ...rest }) => ({
      ...rest,
      matchSnippet: searchTerm ? extractMatchSnippet(abstract ?? null, searchTerm) : null,
    }));

    return { items: itemsWithSnippet, total: Number(countRows[0]?.total ?? 0), limit, offset };
  }

  async fields(): Promise<string[]> {
    const rows = await this.trino.query<{ field: string }>(`
      SELECT DISTINCT field_name AS field
      FROM ${LAKEHOUSE}.works
      WHERE field_name IS NOT NULL
      ORDER BY field_name
      LIMIT 200
    `);
    return rows.map((r) => r.field);
  }

  async domains(): Promise<string[]> {
    const rows = await this.trino.query<{ domain: string }>(`
      SELECT DISTINCT domain
      FROM ${LAKEHOUSE}.works
      WHERE domain IS NOT NULL
      ORDER BY domain
      LIMIT 200
    `);
    return rows.map((r) => r.domain);
  }

  // length = 2 excludes known-corrupted rows in this dataset (e.g. "FRI3131550300",
  // an institution id, or a full institution name) where country_code holds
  // something other than an ISO 3166-1 alpha-2 code — see institutionsByCountry's
  // own copy of this same filter.
  async authorCountries(): Promise<string[]> {
    const rows = await this.trino.query<{ country_code: string }>(`
      SELECT DISTINCT country_code
      FROM ${LAKEHOUSE}.authors
      WHERE country_code IS NOT NULL AND length(country_code) = 2
      ORDER BY country_code
      LIMIT 300
    `);
    return rows.map((r) => r.country_code);
  }

  // Capped well under the lakehouse's full size — a CSV export is a one-shot in-memory
  // build (no streaming), and nobody needs more than this many rows in a spreadsheet.
  async exportCsv(filters: WorkFilters = {}): Promise<string> {
    const conditions = buildWorkConditions(filters);
    const orderBy = orderByClause(
      parseSortSpecs(filters.sortBy, filters.sortDir, SORTABLE_COLUMNS, 'citedByCount'),
      SORTABLE_COLUMNS,
      'id',
    );
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const rows = await this.trino.query<{
      title: string;
      authors: string;
      publication_year: number;
      domain: string | null;
      field: string | null;
      cited_by_count: number;
      is_oa: boolean;
      source_name: string | null;
    }>(`
      SELECT title, authors, publication_year, domain, field_name AS field, cited_by_count, is_oa, source_name
      FROM ${LAKEHOUSE}.works
      ${where}
      ORDER BY ${orderBy}
      LIMIT ${EXPORT_ROW_CAP}
    `);

    const header = [
      'Title',
      'Authors',
      'Year',
      'Domain',
      'Field',
      'Citations',
      'Open Access',
      'Source',
    ];
    const lines = rows.map((r) =>
      [
        csvCell(r.title),
        csvCell(r.authors),
        csvCell(r.publication_year),
        csvCell(r.domain),
        csvCell(r.field),
        csvCell(r.cited_by_count),
        r.is_oa ? 'Yes' : 'No',
        csvCell(r.source_name),
      ].join(','),
    );
    return [header.join(','), ...lines].join('\r\n');
  }

  async findOne(id: string): Promise<WorkDetail | null> {
    // Explicit columns, not SELECT *: the table also has large JSONB blob columns no frontend consumer reads.
    const rows = await this.trino.query<Omit<WorkDetail, 'institutions'>>(`
      SELECT
        w.id, w.doi, w.title, w.abstract, w.publication_year, w.publication_date,
        w.type, w.language, w.domain, w.field_name AS field, w.subfield,
        w.primary_topic, w.keywords, w.cited_by_count, w.referenced_works_count,
        w.is_oa, w.oa_url, w.pdf_url, d.license, w.source_name, w.source_type,
        w.num_authors, w.apc_usd, w.authors
      FROM ${LAKEHOUSE}.works w
      LEFT JOIN ${LAKEHOUSE}.documents d ON d.work_id = w.id
      WHERE w.id = ${sqlString(id)}
      LIMIT 1
    `);
    if (!rows[0]) return null;
    const institutions = await this.workInstitutions(id);
    return { ...rows[0], institutions };
  }

  async workInstitutions(workId: string): Promise<Institution[]> {
    return this.trino.query<Institution>(`
      SELECT DISTINCT i.institution_id AS id, i.display_name AS name,
        i.country_code, i.latitude, i.longitude
      FROM ${LAKEHOUSE}.work_institutions wi
      JOIN ${LAKEHOUSE}.institutions i ON i.institution_id = wi.institution_id
      WHERE wi.work_id = ${sqlString(workId)}
      ORDER BY name, id
    `);
  }

  async statsByYear(filters: WorkFilters = {}): Promise<YearStat[]> {
    const conditions = buildWorkConditions(filters);
    conditions.push('publication_year IS NOT NULL');
    const where = `WHERE ${conditions.join(' AND ')}`;
    return this.trino.query<YearStat>(`
      SELECT
        publication_year,
        COUNT(*)            AS paper_count,
        AVG(cited_by_count) AS avg_citations,
        SUM(cited_by_count) AS total_citations
      FROM ${LAKEHOUSE}.works
      ${where}
      GROUP BY publication_year
      ORDER BY publication_year ASC
    `);
  }

  async statsByField(filters: WorkFilters = {}, limit?: number) {
    const conditions = buildWorkConditions(filters);
    conditions.push('field_name IS NOT NULL');
    const where = `WHERE ${conditions.join(' AND ')}`;
    return this.trino.query<{ field: string; paper_count: number; avg_citations: number }>(`
      SELECT
        field_name AS field,
        COUNT(*)            AS paper_count,
        AVG(cited_by_count) AS avg_citations
      FROM ${LAKEHOUSE}.works
      ${where}
      GROUP BY field_name
      ORDER BY paper_count DESC
      LIMIT ${boundedLimit(limit, 20)}
    `);
  }

  // Unlike field (currently a single value in this corpus — see papers-by-field),
  // publication type has a genuinely useful spread (article/dataset/preprint/
  // book-chapter/...), so it's a meaningful category chart on its own.
  async statsByType(filters: WorkFilters = {}, limit?: number) {
    const conditions = buildWorkConditions(filters);
    conditions.push('type IS NOT NULL');
    const where = `WHERE ${conditions.join(' AND ')}`;
    return this.trino.query<{ type: string; paper_count: number; avg_citations: number }>(`
      SELECT
        type,
        COUNT(*)            AS paper_count,
        AVG(cited_by_count) AS avg_citations
      FROM ${LAKEHOUSE}.works
      ${where}
      GROUP BY type
      ORDER BY paper_count DESC
      LIMIT ${boundedLimit(limit, 20)}
    `);
  }

  // Country of the papers' institutions (author affiliations). A paper with
  // authors in several countries counts once for each of them, and once per
  // country however many of its institutions sit there (the DISTINCT).
  // length = 2 drops the known-corrupt country codes (see institutionsByCountry).
  async statsByCountry(filters: WorkFilters = {}, limit?: number) {
    const where = `WHERE ${buildWorkConditions(filters).join(' AND ')}`;
    return this.trino.query<{
      country_code: string;
      paper_count: number;
      avg_citations: number;
      total_citations: number;
    }>(`
      SELECT
        country_code,
        COUNT(*)            AS paper_count,
        AVG(cited_by_count) AS avg_citations,
        SUM(cited_by_count) AS total_citations
      FROM (
        SELECT DISTINCT i.country_code, fw.id, fw.cited_by_count
        FROM (SELECT id, cited_by_count FROM ${LAKEHOUSE}.works ${where}) fw
        JOIN ${LAKEHOUSE}.work_institutions wi ON wi.work_id = fw.id
        JOIN ${LAKEHOUSE}.institutions i ON i.institution_id = wi.institution_id
        WHERE i.country_code IS NOT NULL AND length(i.country_code) = 2
      ) pc
      GROUP BY country_code
      ORDER BY paper_count DESC
      LIMIT ${boundedLimit(limit, 30, 250)}
    `);
  }

  async scatterSample(filters: WorkFilters = {}, limit?: number) {
    const conditions = buildWorkConditions(filters);
    conditions.push('publication_year IS NOT NULL');
    conditions.push('cited_by_count IS NOT NULL');
    const where = `WHERE ${conditions.join(' AND ')}`;
    return this.trino.query<{
      id: string;
      publication_year: number;
      cited_by_count: number;
      title: string;
    }>(`
      SELECT id, publication_year, cited_by_count, title
      FROM ${LAKEHOUSE}.works
      ${where}
      ORDER BY rand()
      LIMIT ${boundedLimit(limit, 500, 2000)}
    `);
  }

  // Grouped by publication type rather than field: with only one field_name
  // value currently in the corpus, a field x period breakdown degenerates to
  // a single-series chart. Type (article/dataset/preprint/...) has a real
  // spread (21 distinct values here), so the period breakdown is actually
  // informative. Swap back to field_name once the corpus covers more fields.
  async typePeriodStats(filters: WorkFilters = {}, periods?: string) {
    const conditions = buildWorkConditions(filters);
    conditions.push('type IS NOT NULL');
    conditions.push('publication_year IS NOT NULL');
    const where = `WHERE ${conditions.join(' AND ')}`;
    const periodCase = buildPeriodCase(parsePeriods(periods));
    const rows = await this.trino.query<{
      type: string;
      period_index: number | null;
      paper_count: number;
    }>(`
      SELECT type, ${periodCase} AS period_index, COUNT(*) AS paper_count
      FROM ${LAKEHOUSE}.works
      ${where}
      GROUP BY type, ${periodCase}
    `);
    return rows.filter((r) => r.period_index !== null);
  }

  // Publisher vs average APC vs OA ratio — only ~5.75% of this corpus carries
  // APC data, so this is scoped to works that have it rather than the full filter set.
  async apcByPublisher(filters: WorkFilters = {}, limit?: number) {
    const conditions = buildWorkConditions(filters);
    conditions.push('apc_usd IS NOT NULL');
    conditions.push('source_name IS NOT NULL');
    const where = `WHERE ${conditions.join(' AND ')}`;
    return this.trino.query<{
      source_name: string;
      paper_count: number;
      avg_apc: number;
      oa_pct: number;
    }>(`
      SELECT
        source_name,
        COUNT(*)                                                           AS paper_count,
        AVG(apc_usd)                                                       AS avg_apc,
        ROUND(100.0 * COUNT(CASE WHEN is_oa = true THEN 1 END) / COUNT(*), 1) AS oa_pct
      FROM ${LAKEHOUSE}.works
      ${where}
      GROUP BY source_name
      ORDER BY paper_count DESC
      LIMIT ${boundedLimit(limit, 15)}
    `);
  }

  // Citations per APC price band: do pricier journals' papers get cited more?
  // Raw citations favour older papers, so the median sits beside the mean
  // (a few highly cited papers drag the mean up) and the filters can pin a year range.
  async citationsByApcBand(filters: WorkFilters = {}) {
    const conditions = buildWorkConditions(filters);
    conditions.push('apc_usd IS NOT NULL');
    const where = `WHERE ${conditions.join(' AND ')}`;
    // Bands are fixed constants, never user input, so building the CASE from them is safe.
    const bandCase =
      'CASE ' +
      APC_BANDS.map((b, i) => `WHEN apc_usd < ${b.below} THEN ${i}`).join(' ') +
      ` ELSE ${APC_BANDS.length} END`;
    const rows = await this.trino.query<{
      band_index: number;
      paper_count: number;
      avg_citations: number;
      median_citations: number;
    }>(`
      SELECT
        ${bandCase}                                  AS band_index,
        COUNT(*)                                     AS paper_count,
        AVG(cited_by_count)                          AS avg_citations,
        APPROX_PERCENTILE(cited_by_count, 0.5)       AS median_citations
      FROM ${LAKEHOUSE}.works
      ${where}
      GROUP BY ${bandCase}
      ORDER BY band_index
    `);
    return rows.map((r) => ({ ...r, band: APC_BAND_LABELS[r.band_index] }));
  }

  /** The pool's work ids (for freezing a snapshot); at most `cap` + 1, so the caller can tell it overflowed. */
  async poolIds(pool: WorkPool, cap = MAX_POOL_IDS): Promise<string[]> {
    const rows = await this.trino.query<{ id: string }>(`
      SELECT id FROM ${LAKEHOUSE}.works
      WHERE ${buildWorkConditions({ pool }).join(' AND ')}
      ORDER BY id
      LIMIT ${Math.floor(cap) + 1}
    `);
    return rows.map((r) => r.id);
  }

  /** What a BibTeX entry needs, for every pool work (capped like the CSV export). */
  async poolCitations(pool: WorkPool) {
    return this.trino.query<{
      id: string;
      title: string;
      authors: string | null;
      publication_year: number | null;
      source_name: string | null;
      doi: string | null;
      oa_url: string | null;
    }>(`
      SELECT id, title, authors, publication_year, source_name, doi, oa_url
      FROM ${LAKEHOUSE}.works
      WHERE ${buildWorkConditions({ pool }).join(' AND ')}
      ORDER BY cited_by_count DESC, id
      LIMIT ${EXPORT_ROW_CAP}
    `);
  }

  /** One page of a research pool's works, most cited first, with the pool's total size. */
  async poolWorks(pool: WorkPool, limit?: number, offset = 0) {
    const where = `WHERE ${buildWorkConditions({ pool }).join(' AND ')}`;
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    // Sequential, not Promise.all: concurrent queries on the shared client drop rows (see CLAUDE.md).
    const countRows = await this.trino.query<{ total: number }>(
      `SELECT COUNT(*) AS total FROM ${LAKEHOUSE}.works ${where}`,
    );
    const items = await this.trino.query<{
      id: string;
      title: string;
      publication_year: number | null;
      cited_by_count: number;
      is_oa: boolean | null;
      type: string | null;
      source_name: string | null;
    }>(`
      SELECT id, title, publication_year, cited_by_count, is_oa, type, source_name
      FROM ${LAKEHOUSE}.works
      ${where}
      ORDER BY cited_by_count DESC, id
      OFFSET ${safeOffset} LIMIT ${boundedLimit(limit, 50, 1000)}
    `);
    return { total: Number(countRows[0]?.total ?? 0), items };
  }

  /**
   * Institutions behind a research pool's works (for the research map), plus
   * the `extraIds` institutions (saved to the research directly) even when no
   * pool work is theirs. (institution, work) pairs are deduped first, as in
   * institutionRealStatsJoin, so citations aren't multiplied by co-authors.
   */
  async poolInstitutions(pool: WorkPool, extraIds: string[] = []) {
    const where = `WHERE ${buildWorkConditions({ pool }).join(' AND ')}`;
    const fromPool = await this.trino.query<PoolInstitutionRow>(`
      SELECT i.institution_id AS id, i.display_name AS name, ${cleanCountryExpr('i.country_code')} AS country_code,
        i.latitude, i.longitude, COUNT(*) AS paper_count, COALESCE(SUM(pw.cited_by_count), 0) AS cited_by_count
      FROM (
        SELECT DISTINCT wi.institution_id, wi.work_id
        FROM ${LAKEHOUSE}.work_institutions wi
        WHERE wi.work_id IN (SELECT id FROM ${LAKEHOUSE}.works ${where})
      ) pairs
      JOIN (SELECT id, cited_by_count FROM ${LAKEHOUSE}.works ${where}) pw ON pw.id = pairs.work_id
      JOIN ${LAKEHOUSE}.institutions i ON i.institution_id = pairs.institution_id
      GROUP BY i.institution_id, i.display_name, i.country_code, i.latitude, i.longitude
      ORDER BY paper_count DESC
      LIMIT 2000
    `);
    const have = new Set(fromPool.map((r) => r.id));
    const missing = extraIds.filter((id) => !have.has(id)).slice(0, 500);
    const extra =
      missing.length === 0
        ? []
        : await this.trino.query<PoolInstitutionRow>(`
      SELECT institution_id AS id, display_name AS name, ${cleanCountryExpr('country_code')} AS country_code,
        latitude, longitude, 0 AS paper_count, 0 AS cited_by_count
      FROM ${LAKEHOUSE}.institutions
      WHERE institution_id IN (${missing.map(sqlString).join(', ')})
    `);
    return [...fromPool, ...extra]
      .map((r) => ({
        ...r,
        paper_count: Number(r.paper_count) || 0,
        cited_by_count: Number(r.cited_by_count) || 0,
      }))
      .map(withKnownCoords)
      .filter((r) => r.latitude !== null && r.longitude !== null)
      .map((r) => ({ ...r, latitude: Number(r.latitude), longitude: Number(r.longitude) }));
  }

  async oaRatioByYear(filters: WorkFilters = {}) {
    const conditions = buildWorkConditions(filters);
    conditions.push('publication_year IS NOT NULL');
    const where = `WHERE ${conditions.join(' AND ')}`;
    return this.trino.query<{
      publication_year: number;
      total: number;
      oa_count: number;
      oa_pct: number;
    }>(`
      SELECT
        publication_year,
        COUNT(*) AS total,
        COUNT(CASE WHEN is_oa = true THEN 1 END) AS oa_count,
        ROUND(100.0 * COUNT(CASE WHEN is_oa = true THEN 1 END) / COUNT(*), 1) AS oa_pct
      FROM ${LAKEHOUSE}.works
      ${where}
      GROUP BY publication_year
      ORDER BY publication_year ASC
    `);
  }

  async workTopics(workId: string) {
    return this.trino.query<{ topic_id: string; display_name: string; score: number }>(`
      SELECT topic_id, display_name, score
      FROM ${LAKEHOUSE}.work_topics
      WHERE work_id = ${sqlString(workId)}
      ORDER BY score DESC
    `);
  }

  async coAuthors(workId: string) {
    return this.trino.query(`
      SELECT
        author_id,
        display_name,
        country_code,
        first_institution_name
      FROM ${LAKEHOUSE}.work_authors
      WHERE work_id = ${sqlString(workId)}
      ORDER BY display_name ASC
    `);
  }

  async searchAuthors(
    params: AuthorFilter & { limit?: number; offset?: number; sortBy?: string; sortDir?: string },
  ) {
    const limit = boundedLimit(params.limit, 50, MAX_LIST_LIMIT);
    const offset = boundedOffset(params.offset);
    const rows = filterAuthors(await this.sortedAuthors(params.sortBy, params.sortDir), params);
    return { items: rows.slice(offset, offset + limit), total: rows.length, limit, offset };
  }

  async exportAuthorsCsv(
    params: AuthorFilter & { sortBy?: string; sortDir?: string },
  ): Promise<string> {
    const rows = filterAuthors(
      await this.sortedAuthors(params.sortBy, params.sortDir),
      params,
    ).slice(0, AUTHOR_EXPORT_ROW_CAP);
    const header = ['Name', 'ORCID', 'Country', 'Papers', 'Citations', 'h-index'];
    const lines = rows.map((r) =>
      [
        csvCell(r.display_name),
        csvCell(r.orcid),
        csvCell(r.country_code),
        csvCell(r.works_count),
        csvCell(r.cited_by_count),
        csvCell(r.hIndex),
      ].join(','),
    );
    return [header.join(','), ...lines].join('\r\n');
  }

  private hIndexFromCitationRows(
    rows: { author_id: string; cited_by_count: number | null }[],
  ): Map<string, number> {
    const citationsByAuthor = new Map<string, number[]>();
    for (const r of rows) {
      const list = citationsByAuthor.get(r.author_id) ?? [];
      list.push(r.cited_by_count ?? 0);
      citationsByAuthor.set(r.author_id, list);
    }
    return new Map([...citationsByAuthor].map(([id, counts]) => [id, hIndex(counts)]));
  }

  // Every author with real-works statistics and h-index, recomputed from
  // work_authors/works (the precomputed author columns count junk works too).
  private async loadAuthors(): Promise<AuthorRow[]> {
    const rows = await this.trino.query<Omit<AuthorRow, 'hIndex'>>(`
      SELECT a.author_id, a.display_name, a.orcid, ${cleanCountryExpr('a.country_code')} AS country_code,
        COALESCE(agg.real_works_count, 0) AS works_count, COALESCE(agg.real_cited_by_count, 0) AS cited_by_count
      FROM ${LAKEHOUSE}.authors a
      ${authorRealStatsJoin()}
    `);
    const citationRows = await this.trino.query<{
      author_id: string;
      cited_by_count: number | null;
    }>(`
      SELECT wa.author_id, w.cited_by_count
      FROM ${LAKEHOUSE}.work_authors wa
      JOIN ${LAKEHOUSE}.works w ON w.id = wa.work_id
      WHERE ${realWorkFilterExpr('w.title')}
    `);
    const hIndexByAuthor = this.hIndexFromCitationRows(citationRows);
    return rows.map((a) => ({
      ...a,
      works_count: Number(a.works_count) || 0,
      cited_by_count: Number(a.cited_by_count) || 0,
      hIndex: hIndexByAuthor.get(a.author_id) ?? 0,
    }));
  }

  async authorDetail(authorId: string, params: { limit?: number; offset?: number } = {}) {
    // Identity is looked up unfiltered (not via realWorkFilterExpr): an author
    // whose *only* works are junk (e.g. a dataset-file bulk-uploader with 34
    // ".do" replication-script entries and no real papers) still exists as an
    // author and should show their profile with an empty paper list, not 404.
    // Only an author_id with zero work_authors rows at all is genuinely unknown.
    const identityRows = await this.trino.query<{
      display_name: string;
      orcid: string | null;
      country_code: string | null;
      first_institution_name: string | null;
    }>(`
      SELECT wa.display_name, wa.orcid, wa.country_code, wa.first_institution_name
      FROM ${LAKEHOUSE}.work_authors wa
      JOIN ${LAKEHOUSE}.works w ON w.id = wa.work_id
      WHERE wa.author_id = ${sqlString(authorId)}
      ORDER BY w.publication_year DESC
      LIMIT 1
    `);
    if (identityRows.length === 0) {
      return null;
    }
    const identity = identityRows[0];

    const papers = await this.trino.query<{
      id: string;
      title: string;
      publication_year: number;
      field: string;
      domain: string;
      cited_by_count: number;
      is_oa: boolean;
      source_name: string;
    }>(`
      SELECT w.id, w.title, w.publication_year, w.field_name AS field, w.domain, w.cited_by_count, w.is_oa, w.source_name
      FROM ${LAKEHOUSE}.work_authors wa
      JOIN ${LAKEHOUSE}.works w ON w.id = wa.work_id
      WHERE wa.author_id = ${sqlString(authorId)} AND ${realWorkFilterExpr('w.title')}
      ORDER BY w.publication_year DESC
      LIMIT ${AUTHOR_PAPERS_CAP}
    `);

    // h-index, and the stats/charts below, all need every paper's data, not
    // just the page being returned — computed from the full `papers` array
    // before slicing it. The frontend used to derive these itself from what
    // it assumed was the complete list; now that `papers` is just one page,
    // they have to be computed here instead, where the full list still is.
    const years = papers.map((p) => p.publication_year).filter((y): y is number => Boolean(y));
    const fields = [...new Set(papers.map((p) => p.field).filter((f): f is string => Boolean(f)))];
    const totalCitations = papers.reduce((sum, p) => sum + (p.cited_by_count ?? 0), 0);
    const papersByYear = Object.entries(
      years.reduce<Record<number, number>>((acc, y) => ({ ...acc, [y]: (acc[y] ?? 0) + 1 }), {}),
    )
      .map(([year, count]) => ({ year: Number(year), count }))
      .sort((a, b) => a.year - b.year);
    const topCitedPapers = [...papers]
      .sort((a, b) => (b.cited_by_count ?? 0) - (a.cited_by_count ?? 0))
      .slice(0, 10)
      .map((p) => ({ id: p.id, title: p.title, cited_by_count: p.cited_by_count }));

    const limit = boundedLimit(params.limit, 25, 200);
    const offset = boundedOffset(params.offset);
    const page = papers.slice(offset, offset + limit);

    return {
      authorId,
      displayName: identity.display_name,
      orcid: identity.orcid,
      countryCode: identity.country_code,
      firstInstitutionName: identity.first_institution_name,
      hIndex: hIndex(papers.map((p) => p.cited_by_count ?? 0)),
      totalCitations,
      fields,
      yearsActive: years.length ? { min: Math.min(...years), max: Math.max(...years) } : null,
      papersByYear,
      topCitedPapers,
      papersTotal: papers.length,
      limit,
      offset,
      papers: page.map((p) => ({
        id: p.id,
        title: p.title,
        publication_year: p.publication_year,
        field: p.field,
        domain: p.domain,
        cited_by_count: p.cited_by_count,
        is_oa: p.is_oa,
        source_name: p.source_name,
      })),
    };
  }

  /**
   * The scored, globally-sorted institution list that institutionsMap() pages
   * through. Every pan/zoom used to re-run this whole query — a join across
   * institutions/works/authors plus a full in-memory sort — against Trino,
   * which is why zooming felt sluggish (roughly 1-2s per LOD change even
   * though the bbox/zoom filtering itself is cheap). The underlying data only
   * changes on a batch re-import, so it's cached in memory for
   * INSTITUTIONS_CACHE_TTL_MS: institutionsMap() then does its per-request
   * bbox-filter-and-slice in plain JS, with no Trino round-trip at all on a
   * cache hit.
   */
  // Every institution with real-works statistics (works, citations, authors).
  private async loadInstitutions(): Promise<InstitutionRow[]> {
    const rows = await this.trino.query<InstitutionRow>(`
      SELECT i.institution_id AS id, i.display_name AS name, ${cleanCountryExpr('i.country_code')} AS country_code,
        COALESCE(wagg.real_works_count, 0) AS works_count, COALESCE(wagg.real_cited_by_count, 0) AS cited_by_count,
        COALESCE(ac.author_count, 0) AS author_count, i.latitude, i.longitude
      FROM ${LAKEHOUSE}.institutions i
      ${institutionRealStatsJoin()}
    `);
    return rows.map((r) => ({
      ...r,
      works_count: Number(r.works_count) || 0,
      cited_by_count: Number(r.cited_by_count) || 0,
      author_count: Number(r.author_count) || 0,
    }));
  }

  /**
   * The institution snapshot, scored and sorted for the globe; recomputed only
   * when the snapshot itself changes, so a pan or zoom is a pure in-memory
   * bbox filter and slice.
   */
  private async getScoredInstitutions(): Promise<ScoredInstitutionRow[]> {
    const source = await this.institutions.get();
    if (this.scored?.source === source) return this.scored.rows;

    // Three-way weighted importance, used only to decide which institutions survive
    // the zoom-based LOD cutoff — the individual metrics (not this combined
    // score) drive each visual encoding (bar footprint/height/color) on the frontend.
    const rows: ScoredInstitutionRow[] = source
      .filter((r) => r.name !== null)
      .map(withKnownCoords)
      .filter(
        (r) =>
          r.latitude !== null &&
          r.longitude !== null &&
          Number.isFinite(Number(r.latitude)) &&
          Number.isFinite(Number(r.longitude)) &&
          Math.abs(Number(r.latitude)) <= 90 &&
          Math.abs(Number(r.longitude)) <= 180,
      )
      .map((r) => ({
        ...r,
        country_code: r.country_code ?? '',
        latitude: Number(r.latitude),
        longitude: Number(r.longitude),
        rawScore:
          Math.log1p(r.works_count) * 0.35 +
          Math.log1p(r.author_count) * 0.3 +
          Math.log1p(r.cited_by_count) * 0.35,
      }))
      .sort((a, b) => b.rawScore - a.rawScore);
    this.scored = { source, rows };
    return rows;
  }

  // A paper links two countries when its authors' institutions include both;
  // each paper counts once per country pair (the DISTINCT), junk works excluded.
  private async loadCountryPairs() {
    const rows = await this.trino.query<{ a: string; b: string; paper_count: number }>(`
      WITH wc AS (
        SELECT DISTINCT wi.work_id, i.country_code
        FROM ${LAKEHOUSE}.work_institutions wi
        JOIN ${LAKEHOUSE}.works w ON w.id = wi.work_id
        JOIN ${LAKEHOUSE}.institutions i ON i.institution_id = wi.institution_id
        WHERE ${realWorkFilterExpr('w.title')}
          AND i.country_code IS NOT NULL AND length(i.country_code) = 2
      )
      SELECT a.country_code AS a, b.country_code AS b, COUNT(*) AS paper_count
      FROM wc a JOIN wc b ON a.work_id = b.work_id AND a.country_code < b.country_code
      GROUP BY a.country_code, b.country_code
      ORDER BY paper_count DESC
      LIMIT 500
    `);
    return rows.map((r) => ({ a: r.a, b: r.b, paperCount: Number(r.paper_count) || 0 }));
  }

  async countryCollaborations(limit?: number): Promise<CountryCollaboration[]> {
    const [pairs, scored] = [await this.countryPairs.get(), await this.getScoredInstitutions()];
    const anchors = countryAnchors(scored);
    return pairs
      .filter((p) => anchors.has(p.a) && anchors.has(p.b))
      .slice(0, boundedLimit(limit, 150, 500))
      .map((p) => {
        const [aLat, aLng] = anchors.get(p.a)!;
        const [bLat, bLng] = anchors.get(p.b)!;
        return { ...p, from: [aLng, aLat], to: [bLng, bLat] };
      });
  }

  // Institutions sharing papers with one institution, strongest first, with map coordinates.
  async institutionCollaborators(
    institutionId: string,
    limit?: number,
  ): Promise<InstitutionCollaborator[]> {
    const rows = await this.trino.query<{ id: string; paper_count: number }>(`
      SELECT other.institution_id AS id, COUNT(DISTINCT me.work_id) AS paper_count
      FROM ${LAKEHOUSE}.work_institutions me
      JOIN ${LAKEHOUSE}.work_institutions other
        ON other.work_id = me.work_id AND other.institution_id <> me.institution_id
      JOIN ${LAKEHOUSE}.works w ON w.id = me.work_id
      WHERE me.institution_id = ${sqlString(institutionId)} AND ${realWorkFilterExpr('w.title')}
      GROUP BY other.institution_id
      ORDER BY paper_count DESC
      LIMIT 200
    `);
    const byId = new Map((await this.getScoredInstitutions()).map((r) => [r.id, r]));
    return rows
      .filter((r) => byId.has(r.id))
      .slice(0, boundedLimit(limit, 50, 200))
      .map((r) => {
        const inst = byId.get(r.id)!;
        return {
          id: r.id,
          name: inst.name,
          countryCode: inst.country_code,
          paperCount: Number(r.paper_count) || 0,
          coordinates: [inst.longitude, inst.latitude],
        };
      });
  }

  async institutionsMap(query: MapQuery) {
    const scored = await this.getScoredInstitutions();
    if (!scored.length) return emptyFC();

    const maxRaw = scored.reduce((m, r) => Math.max(m, r.rawScore), 0) || 1;
    const limit = maxCount(query.zoom);

    const features = scored
      .map((r) => {
        const score = r.rawScore / maxRaw;
        return { r, score, lat: r.latitude, lng: r.longitude };
      })
      .filter(({ lat, lng }) => inBbox(lat, lng, query))
      .slice(0, limit);

    return {
      type: 'FeatureCollection' as const,
      features: features.map(({ r, score, lat, lng }) => {
        const workCount = Number(r.works_count);
        const authorCount = Number(r.author_count);
        const citationCount = Number(r.cited_by_count);
        return {
          type: 'Feature' as const,
          id: r.id,
          geometry: { type: 'Point' as const, coordinates: [lng, lat] },
          properties: {
            name: r.name,
            workCount,
            authorCount,
            citationCount,
            // Citations per work — the standard bibliometric impact measure, used
            // for the bar's color (falls back to 0 for a work-less institution
            // rather than dividing by zero).
            citationsPerWork: workCount > 0 ? citationCount / workCount : 0,
            score,
            countryCode: r.country_code ?? '',
          },
        };
      }),
    };
  }

  async institutionsByCountry() {
    // length = 2 excludes known-corrupted rows (e.g. "FRI3131550300", an
    // institution id leaking into this column instead of its real ISO code) —
    // also used as the source for the Institutions page's country filter.
    // Counts real (non-junk) works only — the inner DISTINCT dedupes
    // work_institutions' (institution, work) pairs before joining to a
    // country, same reasoning as institutionRealStatsJoin.
    const rows = await this.trino.query<{ country_code: string | null; work_count: number }>(`
      SELECT i.country_code, COUNT(*) AS work_count
      FROM (
        SELECT DISTINCT wi.institution_id, wi.work_id
        FROM ${LAKEHOUSE}.work_institutions wi
        JOIN ${LAKEHOUSE}.works w ON w.id = wi.work_id
        WHERE ${realWorkFilterExpr('w.title')}
      ) dw
      JOIN ${LAKEHOUSE}.institutions i ON i.institution_id = dw.institution_id
      WHERE i.country_code IS NOT NULL AND length(i.country_code) = 2
      GROUP BY i.country_code
    `);
    return rows
      .filter((r) => r.country_code)
      .map((r) => ({
        countryCode: r.country_code as string,
        workCount: Number(r.work_count) || 0,
      }));
  }

  async listInstitutions(
    params: InstitutionFilter & {
      limit?: number;
      offset?: number;
      sortBy?: string;
      sortDir?: string;
    },
  ) {
    const limit = boundedLimit(params.limit, 50, MAX_LIST_LIMIT);
    const offset = boundedOffset(params.offset);
    const rows = filterInstitutions(
      await this.sortedInstitutions(params.sortBy, params.sortDir),
      params,
    );
    const items = rows.slice(offset, offset + limit).map((r) => ({
      id: r.id,
      name: r.name,
      countryCode: r.country_code ?? '',
      workCount: r.works_count,
      authorCount: r.author_count,
      citationCount: r.cited_by_count,
    }));
    return { items, total: rows.length, limit, offset };
  }

  async exportInstitutionsCsv(
    params: InstitutionFilter & { sortBy?: string; sortDir?: string },
  ): Promise<string> {
    const rows = filterInstitutions(
      await this.sortedInstitutions(params.sortBy, params.sortDir),
      params,
    ).slice(0, INSTITUTION_EXPORT_ROW_CAP);
    const header = ['Name', 'Country', 'Works', 'Citations', 'Authors'];
    const lines = rows.map((r) =>
      [
        csvCell(r.name),
        csvCell(r.country_code),
        csvCell(r.works_count),
        csvCell(r.cited_by_count),
        csvCell(r.author_count),
      ].join(','),
    );
    return [header.join(','), ...lines].join('\r\n');
  }

  async getInstitution(id: string) {
    const rows = await this.trino.query<{
      id: string;
      name: string;
      country_code: string | null;
      institution_type: string | null;
      homepage_url: string | null;
      ror: string | null;
      latitude: number | null;
      longitude: number | null;
      works_count: number;
      cited_by_count: number;
    }>(`
      SELECT i.institution_id AS id, i.display_name AS name, i.country_code, i.institution_type,
        i.homepage_url, i.ror, i.latitude, i.longitude,
        COALESCE(wagg.real_works_count, 0) AS works_count, COALESCE(wagg.real_cited_by_count, 0) AS cited_by_count
      FROM ${LAKEHOUSE}.institutions i
      LEFT JOIN (
        SELECT institution_id, COUNT(*) AS real_works_count, COALESCE(SUM(cited_by_count), 0) AS real_cited_by_count
        FROM (
          SELECT DISTINCT wi.institution_id, wi.work_id, w.cited_by_count
          FROM ${LAKEHOUSE}.work_institutions wi
          JOIN ${LAKEHOUSE}.works w ON w.id = wi.work_id
          WHERE wi.institution_id = ${sqlString(id)} AND ${realWorkFilterExpr('w.title')}
        ) dw
        GROUP BY institution_id
      ) wagg ON wagg.institution_id = i.institution_id
      WHERE i.institution_id = ${sqlString(id)}
      LIMIT 1
    `);
    if (!rows[0]) return null;
    const r = withKnownCoords(rows[0]);
    return {
      id: r.id,
      name: r.name,
      countryCode: r.country_code,
      institutionType: r.institution_type,
      homepageUrl: r.homepage_url,
      ror: r.ror,
      latitude: r.latitude,
      longitude: r.longitude,
      workCount: Number(r.works_count),
      citationCount: Number(r.cited_by_count),
    };
  }

  async institutionAuthors(
    institutionId: string,
    params: { limit?: number; offset?: number } = {},
  ) {
    const limit = boundedLimit(params.limit, 25, 200);
    const offset = boundedOffset(params.offset);
    const where = `WHERE wi.institution_id = ${sqlString(institutionId)} AND ${realWorkFilterExpr('w.title')}`;

    // Sequential, not Promise.all: concurrent queries on the shared TrinoService silently return empty rows.
    const items = await this.trino.query<{
      author_id: string;
      display_name: string;
      orcid: string | null;
      country_code: string | null;
      works_count: number;
      cited_by_count: number;
    }>(`
      SELECT DISTINCT a.author_id, a.display_name, a.orcid, a.country_code,
        COALESCE(agg.real_works_count, 0) AS works_count, COALESCE(agg.real_cited_by_count, 0) AS cited_by_count
      FROM ${LAKEHOUSE}.work_institutions wi
      JOIN ${LAKEHOUSE}.works w ON w.id = wi.work_id
      JOIN ${LAKEHOUSE}.authors a ON a.author_id = wi.author_id
      ${authorRealStatsJoin()}
      ${where}
      ORDER BY cited_by_count DESC, a.author_id
      OFFSET ${offset} LIMIT ${limit}
    `);
    const countRows = await this.trino.query<{ total: number }>(`
      SELECT COUNT(DISTINCT a.author_id) AS total
      FROM ${LAKEHOUSE}.work_institutions wi
      JOIN ${LAKEHOUSE}.works w ON w.id = wi.work_id
      JOIN ${LAKEHOUSE}.authors a ON a.author_id = wi.author_id
      ${where}
    `);
    return { items, total: Number(countRows[0]?.total ?? 0), limit, offset };
  }

  async searchInstitutions(q: string) {
    const term = sqlString(`%${q}%`);
    const rows = await this.trino.query<{
      id: string;
      name: string;
      country_code: string;
      works_count: number;
      cited_by_count: number;
      latitude: number | null;
      longitude: number | null;
    }>(`
      SELECT institution_id AS id, display_name AS name, country_code, works_count, cited_by_count, latitude, longitude
      FROM ${LAKEHOUSE}.institutions
      WHERE LOWER(display_name) LIKE LOWER(${term})
      ORDER BY works_count DESC
      LIMIT 20
    `);
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      countryCode: r.country_code ?? '',
      latitude: r.latitude,
      longitude: r.longitude,
      workCount: Number(r.works_count),
      citationCount: Number(r.cited_by_count),
    }));
  }

  async institutionWorks(institutionId: string, params: { limit?: number; offset?: number } = {}) {
    const limit = boundedLimit(params.limit, 25, 200);
    const offset = boundedOffset(params.offset);
    const where = `WHERE wi.institution_id = ${sqlString(institutionId)} AND ${realWorkFilterExpr('w.title')}`;

    // Sequential, not Promise.all: concurrent queries on the shared TrinoService silently return empty rows.
    const items = await this.trino.query<Work>(`
      SELECT DISTINCT
        w.id, w.title, w.publication_year, w.domain, w.field_name AS field, w.cited_by_count,
        w.authors, w.is_oa, w.source_name
      FROM ${LAKEHOUSE}.work_institutions wi
      JOIN ${LAKEHOUSE}.works w ON w.id = wi.work_id
      ${where}
      ORDER BY w.cited_by_count DESC, w.id
      OFFSET ${offset} LIMIT ${limit}
    `);
    const countRows = await this.trino.query<{ total: number }>(`
      SELECT COUNT(DISTINCT w.id) AS total
      FROM ${LAKEHOUSE}.work_institutions wi
      JOIN ${LAKEHOUSE}.works w ON w.id = wi.work_id
      ${where}
    `);
    return { items, total: Number(countRows[0]?.total ?? 0), limit, offset };
  }
}
