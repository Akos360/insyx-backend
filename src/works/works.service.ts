import { BadRequestException, Injectable } from '@nestjs/common';
import { TrinoService } from '../database/trino.service';
import { MapQuery, maxCount, inBbox, emptyFC } from '../common/geo.util';
import { parseSortSpecs, orderByClause, compareBySpecs } from '../common/multi-sort.util';
import institutionCoordsSeed from './institution-coords.seed.json';

const LAKEHOUSE = 'iceberg.scisci';

// The lakehouse doesn't have real institution lat/long yet (currently none of
// the ~8,108 institutions do — see todo.txt). This seed is a one-time
// generated placeholder (random point inside the institution's own country's
// polygon, from Natural Earth 110m boundaries; fully random on the globe for
// institutions with no usable country code) so the 2D/3D maps can show every
// institution at its own point instead of all stacking on one country
// centroid. A real `latitude`/`longitude` value in the DB always wins — this
// is only consulted when those columns are null — so once real coordinates
// land there, this file simply stops being used for that institution.
function seededCoords(institutionId: string): [number, number] | null {
  const pt = (institutionCoordsSeed as unknown as Record<string, [number, number]>)[institutionId];
  return pt ?? null;
}

function withSeededCoords<T extends { id: string; latitude: number | null; longitude: number | null }>(r: T): T {
  if (r.latitude !== null && r.longitude !== null) return r;
  const seeded = seededCoords(r.id);
  return seeded ? { ...r, latitude: seeded[0], longitude: seeded[1] } : r;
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
const MAX_LIST_LIMIT = 10_000;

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
  return conditions;
}

function buildWhere(conditions: string[]): string {
  return conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
}

// Shared between searchAuthors/exportAuthorsCsv — a CSV export is just "the
// same filtered list, unpaginated", so it must filter identically.
function buildAuthorConditions(params: {
  search?: string;
  country?: string;
  hasOrcid?: boolean;
  minWorks?: number;
}): string[] {
  const conditions: string[] = [];
  if (params.search) {
    const term = sqlString(`%${params.search.trim()}%`);
    conditions.push(`LOWER(a.display_name) LIKE LOWER(${term})`);
  }
  if (params.country) {
    // Matches the *cleaned* code (see cleanCountryExpr) — otherwise this would
    // miss every corrupted-but-recoverable row, e.g. filtering by "US" would
    // find exact "US" rows but not "USI3132238960" (a real US institution's
    // id leaked into the column — same bug the SELECT below recovers from).
    conditions.push(`${cleanCountryExpr('a.country_code')} = ${sqlString(params.country)}`);
  }
  if (params.hasOrcid !== undefined) {
    conditions.push(params.hasOrcid ? 'a.orcid IS NOT NULL' : 'a.orcid IS NULL');
  }
  if (params.minWorks !== undefined) {
    // Against the recomputed real works_count (see authorRealStatsJoin), not
    // the precomputed a.works_count — otherwise "min 5 works" would still
    // surface an author whose only 5 "works" are all junk.
    conditions.push(`COALESCE(agg.real_works_count, 0) >= ${params.minWorks}`);
  }
  return conditions;
}

// Shared between listInstitutions/exportInstitutionsCsv, same reasoning as
// buildAuthorConditions above.
function buildInstitutionConditions(params: { search?: string; country?: string; minWorks?: number }): string[] {
  const conditions: string[] = [];
  if (params.search) {
    const term = sqlString(`%${params.search.trim()}%`);
    conditions.push(`LOWER(i.display_name) LIKE LOWER(${term})`);
  }
  if (params.country) {
    conditions.push(`${cleanCountryExpr('i.country_code')} = ${sqlString(params.country)}`);
  }
  if (params.minWorks !== undefined) {
    conditions.push(`COALESCE(wagg.real_works_count, 0) >= ${params.minWorks}`);
  }
  return conditions;
}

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

// The lakehouse import is a batch job (see todo.txt), not a live feed — a
// cache this long is safe, and only matters for picking up a re-import
// without restarting the backend.
const INSTITUTIONS_CACHE_TTL_MS = 15 * 60 * 1000;

@Injectable()
export class WorksService {
  constructor(private readonly trino: TrinoService) {}

  private institutionsCache: { expiresAt: number; rows: ScoredInstitutionRow[] } | null = null;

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
    const orderBy = orderByClause(parseSortSpecs(filters.sortBy, filters.sortDir, SORTABLE_COLUMNS, 'citedByCount'), SORTABLE_COLUMNS, 'id');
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
    const orderBy = orderByClause(parseSortSpecs(filters.sortBy, filters.sortDir, SORTABLE_COLUMNS, 'citedByCount'), SORTABLE_COLUMNS, 'id');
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

    const header = ['Title', 'Authors', 'Year', 'Domain', 'Field', 'Citations', 'Open Access', 'Source'];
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

  async scatterSample(filters: WorkFilters = {}, limit?: number) {
    const conditions = buildWorkConditions(filters);
    conditions.push('publication_year IS NOT NULL');
    conditions.push('cited_by_count IS NOT NULL');
    const where = `WHERE ${conditions.join(' AND ')}`;
    return this.trino.query<{ id: string; publication_year: number; cited_by_count: number; title: string }>(`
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
    const rows = await this.trino.query<{ type: string; period_index: number | null; paper_count: number }>(`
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

  async oaRatioByYear(filters: WorkFilters = {}) {
    const conditions = buildWorkConditions(filters);
    conditions.push('publication_year IS NOT NULL');
    const where = `WHERE ${conditions.join(' AND ')}`;
    return this.trino.query<{ publication_year: number; total: number; oa_count: number; oa_pct: number }>(`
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


  async searchAuthors(params: {
    search?: string;
    country?: string;
    hasOrcid?: boolean;
    minWorks?: number;
    limit?: number;
    offset?: number;
    /** Comma-separated for multi-column sort, e.g. "country,citedByCount". */
    sortBy?: string;
    /** Comma-separated, positionally paired with sortBy, e.g. "asc,desc". */
    sortDir?: string;
  }) {
    const where = buildWhere(buildAuthorConditions(params));
    const limit = boundedLimit(params.limit, 50, MAX_LIST_LIMIT);
    const offset = boundedOffset(params.offset);
    const join = authorRealStatsJoin();

    // hIndex isn't a real column (it's computed post-query from a join — see
    // hIndexForAuthors below), so it can't appear in this map; parseSortSpecs
    // is still told it's a valid key via the second arg, purely so a request
    // naming it doesn't get rejected as unknown.
    const sqlSortColumns = {
      displayName: 'display_name',
      worksCount: 'works_count',
      citedByCount: 'cited_by_count',
      country: 'country_code',
    } as const;
    const specs = parseSortSpecs(params.sortBy, params.sortDir, { ...sqlSortColumns, hIndex: '' }, 'worksCount');
    const sortsByHIndex = specs.some((s) => s.key === 'hIndex');

    if (!sortsByHIndex) {
      const orderBy = orderByClause(specs, sqlSortColumns, 'a.author_id');
      const items = await this.trino.query<{
        author_id: string;
        display_name: string;
        orcid: string | null;
        country_code: string | null;
        works_count: number;
        cited_by_count: number;
      }>(`
        SELECT a.author_id, a.display_name, a.orcid, ${cleanCountryExpr('a.country_code')} AS country_code,
          COALESCE(agg.real_works_count, 0) AS works_count, COALESCE(agg.real_cited_by_count, 0) AS cited_by_count
        FROM ${LAKEHOUSE}.authors a
        ${join}
        ${where}
        ORDER BY ${orderBy}
        OFFSET ${offset} LIMIT ${limit}
      `);
      const hIndexByAuthor = await this.hIndexForAuthors(items.map((a) => a.author_id));
      const itemsWithHIndex = items.map((a) => ({ ...a, hIndex: hIndexByAuthor.get(a.author_id) ?? 0 }));
      const countRows = await this.trino.query<{ total: number }>(`
        SELECT COUNT(*) AS total FROM ${LAKEHOUSE}.authors a ${join} ${where}
      `);
      return { items: itemsWithHIndex, total: Number(countRows[0]?.total ?? 0), limit, offset };
    }

    // h-index requested as a sort key: SQL can't order by a value that isn't a
    // stored column, so fetch every author matching the filters (bounded by
    // the corpus itself — ~100k authors here, not by `limit`), compute h-index
    // for all of them in one join, then sort/paginate in memory. Heavier than
    // the branch above, but only runs when the caller actually sorts by it.
    const allItems = await this.trino.query<{
      author_id: string;
      display_name: string;
      orcid: string | null;
      country_code: string | null;
      works_count: number;
      cited_by_count: number;
    }>(`
      SELECT a.author_id, a.display_name, a.orcid, ${cleanCountryExpr('a.country_code')} AS country_code,
        COALESCE(agg.real_works_count, 0) AS works_count, COALESCE(agg.real_cited_by_count, 0) AS cited_by_count
      FROM ${LAKEHOUSE}.authors a
      ${join}
      ${where}
    `);
    const hIndexByAuthor = await this.hIndexForAllAuthors();
    const enriched = allItems.map((a) => ({ ...a, hIndex: hIndexByAuthor.get(a.author_id) ?? 0 }));
    const bySpecs = compareBySpecs<(typeof enriched)[number]>(specs, {
      displayName: (a) => (a.display_name ?? '').toLowerCase(),
      worksCount: (a) => a.works_count ?? 0,
      citedByCount: (a) => a.cited_by_count ?? 0,
      country: (a) => a.country_code ?? '',
      hIndex: (a) => a.hIndex,
    });
    // author_id breaks ties so pages never repeat or skip authors with equal values.
    enriched.sort((a, b) => bySpecs(a, b) || (a.author_id < b.author_id ? -1 : a.author_id > b.author_id ? 1 : 0));
    return { items: enriched.slice(offset, offset + limit), total: enriched.length, limit, offset };
  }

  // Lower than works' export cap — h-index needs a second batch query over
  // the exported set's author IDs (see hIndexForAuthors), which gets
  // expensive as that IN (...) list grows.
  async exportAuthorsCsv(params: {
    search?: string;
    country?: string;
    hasOrcid?: boolean;
    minWorks?: number;
    sortBy?: string;
    sortDir?: string;
  }): Promise<string> {
    const where = buildWhere(buildAuthorConditions(params));
    const join = authorRealStatsJoin();
    const sqlSortColumns = {
      displayName: 'display_name',
      worksCount: 'works_count',
      citedByCount: 'cited_by_count',
      country: 'country_code',
    } as const;
    // Always sorts by a plain SQL column, unlike searchAuthors — sorting the
    // capped export by h-index would mean computing it for every matching
    // row just to find out which ones make the cut, not just the page shown.
    const orderBy = orderByClause(parseSortSpecs(params.sortBy, params.sortDir, sqlSortColumns, 'worksCount'), sqlSortColumns, 'a.author_id');

    const rows = await this.trino.query<{
      author_id: string;
      display_name: string;
      orcid: string | null;
      country_code: string | null;
      works_count: number;
      cited_by_count: number;
    }>(`
      SELECT a.author_id, a.display_name, a.orcid, ${cleanCountryExpr('a.country_code')} AS country_code,
        COALESCE(agg.real_works_count, 0) AS works_count, COALESCE(agg.real_cited_by_count, 0) AS cited_by_count
      FROM ${LAKEHOUSE}.authors a
      ${join}
      ${where}
      ORDER BY ${orderBy}
      LIMIT ${AUTHOR_EXPORT_ROW_CAP}
    `);
    const hIndexByAuthor = await this.hIndexForAuthors(rows.map((r) => r.author_id));

    const header = ['Name', 'ORCID', 'Country', 'Papers', 'Citations', 'h-index'];
    const lines = rows.map((r) =>
      [
        csvCell(r.display_name),
        csvCell(r.orcid),
        csvCell(r.country_code),
        csvCell(r.works_count),
        csvCell(r.cited_by_count),
        csvCell(hIndexByAuthor.get(r.author_id) ?? 0),
      ].join(','),
    );
    return [header.join(','), ...lines].join('\r\n');
  }

  private hIndexFromCitationRows(rows: { author_id: string; cited_by_count: number | null }[]): Map<string, number> {
    const citationsByAuthor = new Map<string, number[]>();
    for (const r of rows) {
      const list = citationsByAuthor.get(r.author_id) ?? [];
      list.push(r.cited_by_count ?? 0);
      citationsByAuthor.set(r.author_id, list);
    }
    return new Map([...citationsByAuthor].map(([id, counts]) => [id, hIndex(counts)]));
  }

  // `authors.cited_by_count` is a precomputed SUM, not the per-paper list
  // h-index needs — so this re-derives it from work_authors/works, scoped to
  // just the current page (bounded to `limit`, so this stays cheap).
  private async hIndexForAuthors(authorIds: string[]): Promise<Map<string, number>> {
    if (authorIds.length === 0) return new Map();
    const ids = authorIds.map(sqlString).join(', ');
    const rows = await this.trino.query<{ author_id: string; cited_by_count: number | null }>(`
      SELECT wa.author_id, w.cited_by_count
      FROM ${LAKEHOUSE}.work_authors wa
      JOIN ${LAKEHOUSE}.works w ON w.id = wa.work_id
      WHERE wa.author_id IN (${ids}) AND ${realWorkFilterExpr('w.title')}
    `);
    return this.hIndexFromCitationRows(rows);
  }

  // Same shape as hIndexForAuthors but unscoped — used only when sorting by
  // h-index, where every matching author's value is needed up front, not just
  // the current page's.
  private async hIndexForAllAuthors(): Promise<Map<string, number>> {
    const rows = await this.trino.query<{ author_id: string; cited_by_count: number | null }>(`
      SELECT wa.author_id, w.cited_by_count
      FROM ${LAKEHOUSE}.work_authors wa
      JOIN ${LAKEHOUSE}.works w ON w.id = wa.work_id
      WHERE ${realWorkFilterExpr('w.title')}
    `);
    return this.hIndexFromCitationRows(rows);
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
  private async getScoredInstitutions(): Promise<ScoredInstitutionRow[]> {
    const cached = this.institutionsCache;
    if (cached && cached.expiresAt > Date.now()) return cached.rows;

    const rows = await this.trino.query<{
      id: string;
      name: string;
      country_code: string;
      works_count: number;
      cited_by_count: number;
      author_count: number;
      latitude: number | null;
      longitude: number | null;
    }>(`
      SELECT i.institution_id AS id, i.display_name AS name, i.country_code,
        COALESCE(wagg.real_works_count, 0) AS works_count, COALESCE(wagg.real_cited_by_count, 0) AS cited_by_count,
        i.latitude, i.longitude, COALESCE(ac.author_count, 0) AS author_count
      FROM ${LAKEHOUSE}.institutions i
      ${institutionRealStatsJoin()}
      WHERE i.display_name IS NOT NULL
    `);

    // Three-way weighted importance, used only to decide which institutions survive
    // the zoom-based LOD cutoff below — the individual metrics (not this combined
    // score) drive each visual encoding (bar footprint/height/color) on the frontend.
    const scored: ScoredInstitutionRow[] = rows
      .map(withSeededCoords)
      .filter((r) =>
        r.latitude !== null && r.longitude !== null &&
        Number.isFinite(Number(r.latitude)) && Number.isFinite(Number(r.longitude)) &&
        Math.abs(Number(r.latitude)) <= 90 && Math.abs(Number(r.longitude)) <= 180,
      )
      .map((r) => {
        const wc = Number(r.works_count) || 0;
        const ac = Number(r.author_count) || 0;
        const cc = Number(r.cited_by_count) || 0;
        return {
          ...r,
          latitude: Number(r.latitude),
          longitude: Number(r.longitude),
          rawScore: Math.log1p(wc) * 0.35 + Math.log1p(ac) * 0.3 + Math.log1p(cc) * 0.35,
        };
      })
      .sort((a, b) => b.rawScore - a.rawScore);

    this.institutionsCache = { expiresAt: Date.now() + INSTITUTIONS_CACHE_TTL_MS, rows: scored };
    return scored;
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
      .map((r) => ({ countryCode: r.country_code as string, workCount: Number(r.work_count) || 0 }));
  }

  async listInstitutions(params: {
    search?: string;
    country?: string;
    minWorks?: number;
    limit?: number;
    offset?: number;
    /** Comma-separated for multi-column sort, e.g. "country,worksCount". */
    sortBy?: string;
    /** Comma-separated, positionally paired with sortBy, e.g. "asc,desc". */
    sortDir?: string;
  }) {
    const where = buildWhere(buildInstitutionConditions(params));
    const limit = boundedLimit(params.limit, 50, MAX_LIST_LIMIT);
    const offset = boundedOffset(params.offset);
    const sortColumnMap = {
      name: 'display_name',
      worksCount: 'works_count',
      citedByCount: 'cited_by_count',
      authorCount: 'author_count',
      country: 'country_code',
    } as const;
    const orderBy = orderByClause(parseSortSpecs(params.sortBy, params.sortDir, sortColumnMap, 'worksCount'), sortColumnMap, 'i.institution_id');
    const join = institutionRealStatsJoin();

    const rows = await this.trino.query<{
      id: string;
      name: string;
      country_code: string | null;
      works_count: number;
      cited_by_count: number;
      author_count: number;
    }>(`
      SELECT i.institution_id AS id, i.display_name AS name, ${cleanCountryExpr('i.country_code')} AS country_code,
        COALESCE(wagg.real_works_count, 0) AS works_count, COALESCE(wagg.real_cited_by_count, 0) AS cited_by_count,
        COALESCE(ac.author_count, 0) AS author_count
      FROM ${LAKEHOUSE}.institutions i
      ${join}
      ${where}
      ORDER BY ${orderBy}
      OFFSET ${offset} LIMIT ${limit}
    `);
    const countRows = await this.trino.query<{ total: number }>(`
      SELECT COUNT(*) AS total FROM ${LAKEHOUSE}.institutions i ${join} ${where}
    `);

    const items = rows.map((r) => ({
      id: r.id,
      name: r.name,
      countryCode: r.country_code ?? '',
      workCount: Number(r.works_count),
      authorCount: Number(r.author_count),
      citationCount: Number(r.cited_by_count),
    }));
    return { items, total: Number(countRows[0]?.total ?? 0), limit, offset };
  }

  async exportInstitutionsCsv(params: {
    search?: string;
    country?: string;
    minWorks?: number;
    sortBy?: string;
    sortDir?: string;
  }): Promise<string> {
    const where = buildWhere(buildInstitutionConditions(params));
    const join = institutionRealStatsJoin();
    const sortColumnMap = {
      name: 'display_name',
      worksCount: 'works_count',
      citedByCount: 'cited_by_count',
      authorCount: 'author_count',
      country: 'country_code',
    } as const;
    const orderBy = orderByClause(parseSortSpecs(params.sortBy, params.sortDir, sortColumnMap, 'worksCount'), sortColumnMap, 'i.institution_id');

    const rows = await this.trino.query<{
      name: string;
      country_code: string | null;
      works_count: number;
      cited_by_count: number;
      author_count: number;
    }>(`
      SELECT i.display_name AS name, ${cleanCountryExpr('i.country_code')} AS country_code,
        COALESCE(wagg.real_works_count, 0) AS works_count, COALESCE(wagg.real_cited_by_count, 0) AS cited_by_count,
        COALESCE(ac.author_count, 0) AS author_count
      FROM ${LAKEHOUSE}.institutions i
      ${join}
      ${where}
      ORDER BY ${orderBy}
      LIMIT ${INSTITUTION_EXPORT_ROW_CAP}
    `);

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
    const r = withSeededCoords(rows[0]);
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

  async institutionAuthors(institutionId: string, params: { limit?: number; offset?: number } = {}) {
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
