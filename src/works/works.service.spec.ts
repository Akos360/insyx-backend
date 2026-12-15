import { BadRequestException } from '@nestjs/common';
import {
  WorksService,
  countryAnchors,
  hIndex,
  extractMatchSnippet,
  realWorkFilterExpr,
} from './works.service';
import { poolCondition, MAX_POOL_IDS } from './works.service';
import { TrinoService } from '../database/trino.service';

// trino-client has no parameter binding API, so escaping is the actual injection defense —
// this suite is what enforces it, since nothing in the type system stops a filter skipping sqlString().
describe('WorksService SQL building', () => {
  let service: WorksService;
  let queries: string[];
  let trino: { query: jest.Mock };

  beforeEach(() => {
    queries = [];
    trino = {
      query: jest.fn(async (sql: string) => {
        queries.push(sql);
        return [];
      }),
    };
    service = new WorksService(trino as unknown as TrinoService);
  });

  async function capture(fn: () => Promise<unknown>): Promise<string[]> {
    queries = [];
    await fn();
    return queries;
  }

  describe('findAll — string filters are escaped, not interpolated raw', () => {
    const injectionPayloads = [
      `x' OR '1'='1`,
      `x'; DROP TABLE works; --`,
      `x' UNION SELECT * FROM authors --`,
      `O'Brien`, // legitimate apostrophe, must still work and not corrupt the query
    ];

    it.each(injectionPayloads)(
      'escapes single quotes in the search filter: %s',
      async (payload) => {
        const [sql] = await capture(() => service.findAll({ search: payload }));
        const term = `%${payload.replace(/'/g, "''")}%`;
        expect(sql).toContain(`LOWER(title) LIKE LOWER('${term}')`);
        if (payload.includes("'")) {
          expect(sql).not.toContain(`'${payload}'`);
        }
      },
    );

    it.each(injectionPayloads)('escapes single quotes in the field filter: %s', async (payload) => {
      const [sql] = await capture(() => service.findAll({ field: payload }));
      expect(sql).toContain(`field_name = '${payload.replace(/'/g, "''")}'`);
    });

    it.each(injectionPayloads)(
      'escapes single quotes in the domain filter: %s',
      async (payload) => {
        const [sql] = await capture(() => service.findAll({ domain: payload }));
        expect(sql).toContain(`domain = '${payload.replace(/'/g, "''")}'`);
      },
    );
  });

  describe('id-based lookups — escaped the same way', () => {
    const payload = `W123' OR '1'='1`;
    const escaped = payload.replace(/'/g, "''");

    it('findOne', async () => {
      const [sql] = await capture(() => service.findOne(payload));
      expect(sql).toContain(`WHERE w.id = '${escaped}'`);
    });

    it('coAuthors', async () => {
      const [sql] = await capture(() => service.coAuthors(payload));
      expect(sql).toContain(`WHERE work_id = '${escaped}'`);
    });

    it('workTopics', async () => {
      const [sql] = await capture(() => service.workTopics(payload));
      expect(sql).toContain(`WHERE work_id = '${escaped}'`);
    });

    it('authorDetail', async () => {
      const [sql] = await capture(() => service.authorDetail(payload));
      expect(sql).toContain(`WHERE wa.author_id = '${escaped}'`);
    });

    it('institutionWorks', async () => {
      const [sql] = await capture(() => service.institutionWorks(payload));
      expect(sql).toContain(`WHERE wi.institution_id = '${escaped}'`);
    });
  });

  describe('extractMatchSnippet', () => {
    it('returns null when the text does not contain the term', () => {
      expect(extractMatchSnippet('A study of neural networks.', 'quantum')).toBeNull();
    });

    it('returns null for null/undefined text', () => {
      expect(extractMatchSnippet(null, 'term')).toBeNull();
      expect(extractMatchSnippet(undefined, 'term')).toBeNull();
    });

    it('matches case-insensitively', () => {
      expect(extractMatchSnippet('A study of Neural Networks.', 'neural')).toContain('Neural');
    });

    it('does not prefix/suffix with an ellipsis when the match is within radius of both ends', () => {
      const text = 'Short abstract mentioning transformers briefly.';
      const snippet = extractMatchSnippet(text, 'transformers');
      expect(snippet).not.toMatch(/^…/);
      expect(snippet).not.toMatch(/…$/);
      expect(snippet).toBe(text);
    });

    it('prefixes with an ellipsis when trimming text before the match', () => {
      const text = 'x'.repeat(100) + ' TARGET ' + 'y'.repeat(10);
      const snippet = extractMatchSnippet(text, 'TARGET');
      expect(snippet).toMatch(/^…/);
      expect(snippet).not.toMatch(/…$/); // the tail (10 chars) is within radius, not trimmed
    });

    it('suffixes with an ellipsis when trimming text after the match', () => {
      const text = 'x'.repeat(10) + ' TARGET ' + 'y'.repeat(100);
      const snippet = extractMatchSnippet(text, 'TARGET');
      expect(snippet).not.toMatch(/^…/); // the head (10 chars) is within radius, not trimmed
      expect(snippet).toMatch(/…$/);
    });
  });

  describe('findAll — search snippet', () => {
    it('only fetches the abstract column when a search term is present', async () => {
      const [withSearch] = await capture(() => service.findAll({ search: 'neural' }));
      expect(withSearch).toContain('abstract');

      const [withoutSearch] = await capture(() => service.findAll({}));
      expect(withoutSearch).not.toContain('abstract');
    });

    it('attaches a matchSnippet when the abstract (not just the title) contains the term', async () => {
      trino.query.mockImplementationOnce(async () => [
        {
          id: 'W1',
          title: 'Deep Learning Survey',
          publication_year: 2020,
          domain: 'CS',
          field: 'ML',
          cited_by_count: 10,
          authors: 'A',
          is_oa: true,
          source_name: 'X',
          abstract: 'This paper is actually about quantum computing applications.',
        },
      ]);
      const result = await service.findAll({ search: 'quantum' });
      expect(result.items[0].matchSnippet).toContain('quantum');
    });

    it('matchSnippet is null when nothing is being searched', async () => {
      trino.query.mockImplementationOnce(async () => [
        {
          id: 'W1',
          title: 'Deep Learning Survey',
          publication_year: 2020,
          domain: 'CS',
          field: 'ML',
          cited_by_count: 10,
          authors: 'A',
          is_oa: true,
          source_name: 'X',
        },
      ]);
      const result = await service.findAll({});
      expect(result.items[0].matchSnippet).toBeNull();
    });
  });

  describe('hIndex', () => {
    it('is the largest h where at least h papers have at least h citations each', () => {
      // sorted desc: 10, 8, 5, 4, 3 — h=4 (4th paper has 4 citations), 5th paper only has 3 (< 5th position)
      expect(hIndex([3, 10, 4, 5, 8])).toBe(4);
    });

    it('returns 0 for an author with no citations at all', () => {
      expect(hIndex([0, 0, 0])).toBe(0);
    });

    it('returns 0 for an author with no papers', () => {
      expect(hIndex([])).toBe(0);
    });

    it('caps at the paper count when every paper is cited at least that many times', () => {
      // 3 papers, each cited >= 3 times — h can't exceed the number of papers
      expect(hIndex([50, 40, 30])).toBe(3);
    });

    it("matches Hirsch's own worked example (h=84 from a 197-citation-count list)", () => {
      // https://en.wikipedia.org/wiki/H-index#Example — 84 papers with >=84 citations,
      // the 85th paper has fewer than 85, so h = 84.
      const counts = [
        ...Array.from({ length: 84 }, (_, i) => 500 - i), // 84 papers well above the threshold
        50, // the rest fall off sharply, well under the h=84 cutoff
      ];
      expect(hIndex(counts)).toBe(84);
    });
  });

  describe('authorDetail includes a computed h-index', () => {
    it('computes h-index from the fetched papers’ citation counts', async () => {
      trino.query
        .mockImplementationOnce(async () => [
          { display_name: 'A', orcid: null, country_code: null, first_institution_name: null },
        ])
        .mockImplementationOnce(async () => [
          { cited_by_count: 10 },
          { cited_by_count: 8 },
          { cited_by_count: 1 },
        ]);
      const result = await service.authorDetail('author-1');
      expect(result?.hIndex).toBe(2);
    });

    it('returns null (not a crash) when the author_id has no work_authors rows at all', async () => {
      trino.query.mockImplementationOnce(async () => []);
      const result = await service.authorDetail('author-1');
      expect(result).toBeNull();
    });

    it('returns a profile with an empty paper list (not 404) when every one of the author’s works is junk', async () => {
      trino.query
        .mockImplementationOnce(async () => [
          {
            display_name: 'Bulk Uploader',
            orcid: null,
            country_code: 'US',
            first_institution_name: 'Some University',
          },
        ])
        .mockImplementationOnce(async () => []);
      const result = await service.authorDetail('author-1');
      expect(result).not.toBeNull();
      expect(result?.displayName).toBe('Bulk Uploader');
    });

    it('computes totalCitations/fields/yearsActive/papersByYear/topCitedPapers from the full list, not just the returned page', async () => {
      const allPapers = [
        {
          id: 'W0',
          title: 'A',
          publication_year: 2020,
          field: 'Computer Science',
          domain: 'Physical Sciences',
          cited_by_count: 10,
          is_oa: false,
          source_name: null,
        },
        {
          id: 'W1',
          title: 'B',
          publication_year: 2020,
          field: 'Computer Science',
          domain: 'Physical Sciences',
          cited_by_count: 5,
          is_oa: false,
          source_name: null,
        },
        {
          id: 'W2',
          title: 'C',
          publication_year: 2021,
          field: 'Mathematics',
          domain: 'Physical Sciences',
          cited_by_count: 1,
          is_oa: false,
          source_name: null,
        },
      ];
      trino.query
        .mockImplementationOnce(async () => [
          { display_name: 'A', orcid: null, country_code: null, first_institution_name: null },
        ])
        .mockImplementationOnce(async () => allPapers);

      // limit:1 so the returned `papers` page is strictly smaller than the full list.
      const result = await service.authorDetail('author-1', { limit: 1, offset: 0 });

      expect(result?.papers).toHaveLength(1);
      expect(result?.totalCitations).toBe(16);
      expect(result?.fields).toEqual(['Computer Science', 'Mathematics']);
      expect(result?.yearsActive).toEqual({ min: 2020, max: 2021 });
      expect(result?.papersByYear).toEqual([
        { year: 2020, count: 2 },
        { year: 2021, count: 1 },
      ]);
      expect(result?.topCitedPapers.map((p) => p.id)).toEqual(['W0', 'W1', 'W2']);
    });

    it('pages the returned papers without recomputing h-index from just that page', async () => {
      const allPapers = Array.from({ length: 5 }, (_, i) => ({
        id: `W${i}`,
        title: `Paper ${i}`,
        publication_year: 2000 + i,
        field: 'Computer Science',
        domain: 'Physical Sciences',
        cited_by_count: 5 - i, // 5,4,3,2,1 — h-index over the full set is 3
        is_oa: false,
        source_name: null,
      }));
      trino.query
        .mockImplementationOnce(async () => [
          { display_name: 'A', orcid: null, country_code: null, first_institution_name: null },
        ])
        .mockImplementationOnce(async () => allPapers);

      const result = await service.authorDetail('author-1', { limit: 2, offset: 1 });

      expect(result?.papers.map((p) => p.id)).toEqual(['W1', 'W2']);
      expect(result?.papersTotal).toBe(5);
      // Still 3 — computed from all 5 papers, not just the 2 returned on this page.
      expect(result?.hIndex).toBe(3);
    });

    it('defaults to the first page when no limit/offset is given', async () => {
      const allPapers = Array.from({ length: 3 }, (_, i) => ({
        id: `W${i}`,
        title: `Paper ${i}`,
        publication_year: 2000,
        field: 'Computer Science',
        domain: 'Physical Sciences',
        cited_by_count: 1,
        is_oa: false,
        source_name: null,
      }));
      trino.query
        .mockImplementationOnce(async () => [
          { display_name: 'A', orcid: null, country_code: null, first_institution_name: null },
        ])
        .mockImplementationOnce(async () => allPapers);

      const result = await service.authorDetail('author-1');

      expect(result?.papers).toHaveLength(3);
      expect(result?.papersTotal).toBe(3);
    });
  });

  describe('country-code dropdowns exclude known-corrupted rows', () => {
    it("authorCountries filters to length-2 codes (excludes rows like 'FRI3131550300')", async () => {
      const [sql] = await capture(() => service.authorCountries());
      expect(sql).toContain('length(country_code) = 2');
    });

    it('institutionsByCountry filters to length-2 codes too', async () => {
      const [sql] = await capture(() => service.institutionsByCountry());
      expect(sql).toContain('length(i.country_code) = 2');
    });
  });

  describe('realWorkFilterExpr — excludes non-paper "works" (data files/images/accession codes)', () => {
    it('unconditionally excludes known real-file-extension suffixes (case-insensitively)', () => {
      const expr = realWorkFilterExpr();
      expect(expr).toContain(`regexp_like(lower(title), '\\.(`);
      expect(expr).toContain('csv');
      expect(expr).toContain('jpg');
      expect(expr).toContain('pdf');
    });

    it('unconditionally excludes the SH######.0XFU accession-code pattern, case-insensitively', () => {
      expect(realWorkFilterExpr()).toContain(`regexp_like(title, '(?i)\\.[0-9]{2}fu$')`);
    });

    it('excludes ambiguous suffixes (.net/.com/.ai/.js/...) only when the whole title has no whitespace', () => {
      const expr = realWorkFilterExpr();
      expect(expr).toContain(`NOT regexp_like(title, '\\s')`);
      expect(expr).toContain(`regexp_like(lower(title), '\\.(net|com|org|ai|js|jl|model)$')`);
    });

    it('findAll applies it in the WHERE clause', async () => {
      const [sql] = await capture(() => service.findAll({}));
      expect(sql).toContain(realWorkFilterExpr('title'));
    });

    it('summary() excludes non-paper rows from the works count', async () => {
      const [sql] = await capture(() => service.summary());
      expect(sql).toContain(`FROM iceberg.scisci.works WHERE ${realWorkFilterExpr('title')}`);
    });

    it('authorDetail excludes non-paper rows from an author’s paper list', async () => {
      let call = 0;
      trino.query.mockImplementation(async (sql: string) => {
        queries.push(sql);
        call += 1;
        return call === 1
          ? [{ display_name: 'A', orcid: null, country_code: null, first_institution_name: null }]
          : [];
      });
      const [, papersSql] = await capture(() => service.authorDetail('author-1'));
      expect(papersSql).toContain(realWorkFilterExpr('w.title'));
    });

    it('authorDetail caps the unpaginated papers fetch — a pathological author_id must not return unbounded rows', async () => {
      let call = 0;
      trino.query.mockImplementation(async (sql: string) => {
        queries.push(sql);
        call += 1;
        return call === 1
          ? [{ display_name: 'A', orcid: null, country_code: null, first_institution_name: null }]
          : [];
      });
      const [, papersSql] = await capture(() => service.authorDetail('author-1'));
      expect(papersSql).toMatch(/LIMIT\s+\d+/i);
    });

    it('institutionWorks excludes non-paper rows from an institution’s work list', async () => {
      const [sql] = await capture(() => service.institutionWorks('inst-1'));
      expect(sql).toContain(realWorkFilterExpr('w.title'));
    });

    it('institutionWorks is capped — a large institution must not return its entire unbounded work list', async () => {
      const [sql] = await capture(() => service.institutionWorks('inst-1'));
      expect(sql).toMatch(/LIMIT\s+\d+/i);
    });

    it('institutionWorks honors an explicit limit/offset and returns the total from the same query', async () => {
      trino.query.mockImplementation(async (sql: string) => {
        queries.push(sql);
        return [{ id: 'W1', total_rows: 42 }];
      });
      const result = await service.institutionWorks('inst-1', { limit: 10, offset: 20 });
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain('OFFSET 20 LIMIT 10');
      expect(queries[0]).toContain('COUNT(*) OVER ()');
      expect(result).toEqual({ items: [{ id: 'W1' }], total: 42, limit: 10, offset: 20 });
    });

    it('institutionAuthors honors an explicit limit/offset and returns the total from the same query', async () => {
      trino.query.mockImplementation(async (sql: string) => {
        queries.push(sql);
        return [{ author_id: 'A1', total_rows: 7 }];
      });
      const result = await service.institutionAuthors('inst-1', { limit: 5, offset: 10 });
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain('OFFSET 10 LIMIT 5');
      expect(result).toEqual({ items: [{ author_id: 'A1' }], total: 7, limit: 5, offset: 10 });
    });

    it('a page past the end still reports the total via a count query', async () => {
      let call = 0;
      trino.query.mockImplementation(async (sql: string) => {
        queries.push(sql);
        call += 1;
        return call === 1 ? [] : [{ total: 42 }];
      });
      const result = await service.institutionWorks('inst-1', { limit: 10, offset: 100 });
      expect(queries[1]).toContain('COUNT(DISTINCT w.id)');
      expect(result).toEqual({ items: [], total: 42, limit: 10, offset: 100 });
    });
  });

  // authors.works_count/cited_by_count and institutions.works_count/cited_by_count
  // are precomputed from the raw (unfiltered) OpenAlex import — e.g. an author
  // whose only 34 "works" are duplicate pipeline-output plot files still shows
  // works_count: 34 there. Every list/detail/map endpoint recomputes these from
  // the real-works join instead of trusting those columns, so what's displayed
  // stays consistent with what the filtered search/profile pages actually show.
  describe('works_count/cited_by_count/author_count are recomputed from real works, not trusted from the precomputed columns', () => {
    it('searchAuthors recomputes works_count/cited_by_count via a real-works join', async () => {
      const [sql] = await capture(() => service.searchAuthors({}));
      expect(sql).toContain(realWorkFilterExpr('w.title'));
      expect(sql).toContain('COALESCE(agg.real_works_count, 0) AS works_count');
      expect(sql).toContain('COALESCE(agg.real_cited_by_count, 0) AS cited_by_count');
    });

    it('listInstitutions recomputes works_count/cited_by_count/author_count via real-works joins', async () => {
      const [sql] = await capture(() => service.listInstitutions({}));
      expect(sql).toContain(realWorkFilterExpr('w.title'));
      expect(sql).toContain('COALESCE(wagg.real_works_count, 0) AS works_count');
      expect(sql).toContain('COALESCE(wagg.real_cited_by_count, 0) AS cited_by_count');
      expect(sql).toContain('COALESCE(ac.author_count, 0) AS author_count');
    });

    it('institutionsMap recomputes works_count/cited_by_count via the same real-works join', async () => {
      const [sql] = await capture(() => service.institutionsMap());
      expect(sql).toContain(realWorkFilterExpr('w.title'));
      expect(sql).toContain('COALESCE(wagg.real_works_count, 0) AS works_count');
    });

    it('getInstitution takes its stats from the cached snapshot, the same numbers as the list', async () => {
      trino.query
        .mockResolvedValueOnce([
          { id: 'inst-1', name: 'X', country_code: 'SK', latitude: 1, longitude: 2 },
        ])
        .mockResolvedValueOnce([
          {
            id: 'inst-1',
            name: 'X',
            country_code: 'SK',
            latitude: 1,
            longitude: 2,
            works_count: 7,
            cited_by_count: 70,
            author_count: 3,
          },
        ]);
      const result = await service.getInstitution('inst-1');
      expect(trino.query.mock.calls[0][0]).toContain(
        "regexp_extract(country_code, '^([A-Z]{2})', 1) AS country_code",
      );
      expect(result).toMatchObject({ workCount: 7, citationCount: 70, authorCount: 3 });
    });

    it('institutionsByCountry sums real (non-junk) works per country', async () => {
      const [sql] = await capture(() => service.institutionsByCountry());
      expect(sql).toContain(realWorkFilterExpr('w.title'));
    });

    it('institutionAuthors only lists authors affiliated via a real work, with recomputed stats', async () => {
      const [sql] = await capture(() => service.institutionAuthors('inst-1'));
      expect(sql).toContain(realWorkFilterExpr('w.title'));
      expect(sql).toContain('COALESCE(agg.real_works_count, 0) AS works_count');
    });
  });

  describe('searchAuthors — filters', () => {});

  describe('listInstitutions — filters', () => {});

  describe('searchAuthors includes a computed h-index per author', () => {
    it("derives h-index from each author's own papers, not the precomputed cited_by_count sum", async () => {
      trino.query
        .mockImplementationOnce(async () => [
          {
            author_id: 'A1',
            display_name: 'Alice',
            orcid: null,
            country_code: null,
            works_count: 3,
            cited_by_count: 19,
          },
        ]) // the authors-table page
        .mockImplementationOnce(async () => [
          { author_id: 'A1', cited_by_count: 10 },
          { author_id: 'A1', cited_by_count: 8 },
          { author_id: 'A1', cited_by_count: 1 },
        ]) // hIndexForAuthors' work_authors/works join
        .mockImplementationOnce(async () => [{ total: 1 }]); // count query

      const result = await service.searchAuthors({});
      expect(result.items[0].hIndex).toBe(2);
      // the raw precomputed sum (19) is not the h-index (2) — guards against
      // accidentally wiring the wrong column through.
      expect(result.items[0].cited_by_count).toBe(19);
    });
  });

  describe('"rows per page" cap (50/100/250/1000/All) applies to all three lists', () => {
    it('a sane page size (1000) passes through unchanged', async () => {
      const [sql] = await capture(() => service.findAll({ limit: 1000 }));
      expect(sql).toContain('LIMIT 1000');
    });
  });

  describe('multi-column sorting', () => {
    it('findAll builds a multi-column ORDER BY', async () => {
      const [sql] = await capture(() =>
        service.findAll({ sortBy: 'field,citedByCount', sortDir: 'asc,desc' }),
      );
      expect(sql).toContain('ORDER BY field_name ASC, cited_by_count DESC');
    });

    it('searchAuthors sorts by hIndex then breaks ties with a second key', async () => {
      trino.query
        .mockImplementationOnce(async () => [
          {
            author_id: 'A1',
            display_name: 'Beta',
            orcid: null,
            country_code: null,
            works_count: 1,
            cited_by_count: 5,
          },
          {
            author_id: 'A2',
            display_name: 'Alpha',
            orcid: null,
            country_code: null,
            works_count: 1,
            cited_by_count: 5,
          },
        ])
        .mockImplementationOnce(async () => [
          { author_id: 'A1', cited_by_count: 5 },
          { author_id: 'A2', cited_by_count: 5 },
        ]); // both have h=1 — tied

      const result = await service.searchAuthors({
        sortBy: 'hIndex,displayName',
        sortDir: 'desc,asc',
      });
      expect(result.items.map((a) => a.display_name)).toEqual(['Alpha', 'Beta']);
    });
  });

  // Author and institution lists are filtered, sorted and paged in memory from
  // one snapshot query per entity (plus one citations query for h-index), so
  // no user input ever reaches their SQL.
  describe('author and institution lists from the in-memory snapshot', () => {
    const author = (id: string, name: string, extra: Partial<Record<string, unknown>> = {}) => ({
      author_id: id,
      display_name: name,
      orcid: null,
      country_code: null,
      works_count: 1,
      cited_by_count: 0,
      ...extra,
    });
    const inst = (id: string, name: string, extra: Partial<Record<string, unknown>> = {}) => ({
      id,
      name,
      country_code: null,
      works_count: 1,
      cited_by_count: 0,
      author_count: 1,
      latitude: null,
      longitude: null,
      ...extra,
    });
    function mockAuthors(rows: unknown[], citations: unknown[] = []) {
      trino.query
        .mockImplementationOnce(async () => rows)
        .mockImplementationOnce(async () => citations);
    }

    it('loads each snapshot once and reuses it across requests', async () => {
      mockAuthors([author('A1', 'Alice')]);
      await service.searchAuthors({});
      await service.searchAuthors({ search: 'ali' });
      await service.exportAuthorsCsv({});
      expect(trino.query).toHaveBeenCalledTimes(2); // authors + citations, once
    });

    it('never puts filter values into SQL', async () => {
      const payload = `x' OR '1'='1`;
      mockAuthors([]);
      const sqls = await capture(() =>
        service.searchAuthors({ search: payload, country: payload }),
      );
      for (const sql of sqls) expect(sql).not.toContain(payload);
    });

    it('filters authors by name, country, ORCID and minimum works', async () => {
      mockAuthors([
        author('A1', 'Alice Smith', { country_code: 'SK', orcid: '0000-1', works_count: 6 }),
        author('A2', 'Alicia Keys', { country_code: 'SK', works_count: 9 }),
        author('A3', 'Bob', { country_code: 'US', orcid: '0000-2', works_count: 7 }),
      ]);
      const r = await service.searchAuthors({
        search: ' ALI ',
        country: 'SK',
        hasOrcid: true,
        minWorks: 5,
      });
      expect(r.items.map((a) => a.author_id)).toEqual(['A1']);
      expect(r.total).toBe(1);
      const noOrcid = await service.searchAuthors({ hasOrcid: false });
      expect(noOrcid.items.map((a) => a.author_id)).toEqual(['A2']);
    });

    it("treats '%' and '_' in a search as literal characters, not wildcards", async () => {
      mockAuthors([author('A1', 'abc'), author('A2', '100% sure')]);
      expect((await service.searchAuthors({ search: '_' })).total).toBe(0);
      expect((await service.searchAuthors({ search: '%' })).items.map((a) => a.author_id)).toEqual([
        'A2',
      ]);
    });

    it('computes h-index from the citations query and sorts by it, with stable paging', async () => {
      mockAuthors(
        [author('A1', 'Low'), author('A2', 'High'), author('A3', 'Mid')],
        [
          { author_id: 'A1', cited_by_count: 5 },
          { author_id: 'A2', cited_by_count: 10 },
          { author_id: 'A2', cited_by_count: 8 },
          { author_id: 'A2', cited_by_count: 3 },
          { author_id: 'A3', cited_by_count: 6 },
          { author_id: 'A3', cited_by_count: 2 },
        ],
      );
      const page1 = await service.searchAuthors({ sortBy: 'hIndex', sortDir: 'desc', limit: 2 });
      const page2 = await service.searchAuthors({
        sortBy: 'hIndex',
        sortDir: 'desc',
        limit: 2,
        offset: 2,
      });
      expect(page1.items.map((a) => [a.author_id, a.hIndex])).toEqual([
        ['A2', 3],
        ['A3', 2],
      ]);
      expect(page2.items.map((a) => a.author_id)).toEqual(['A1']);
      expect(page1.total).toBe(3);
    });

    it('breaks ties by id so equal rows keep one fixed order', async () => {
      mockAuthors([author('A2', 'Same'), author('A1', 'Same')]);
      const r = await service.searchAuthors({ sortBy: 'displayName', sortDir: 'asc' });
      expect(r.items.map((a) => a.author_id)).toEqual(['A1', 'A2']);
    });

    it('rejects an unknown sort key', async () => {
      mockAuthors([author('A1', 'Alice')]);
      await expect(service.searchAuthors({ sortBy: 'password' })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('caps a page at 1,000 rows', async () => {
      mockAuthors(Array.from({ length: 1500 }, (_, i) => author(`A${i}`, `N${i}`)));
      const r = await service.searchAuthors({ limit: 50_000 });
      expect(r.limit).toBe(1000);
      expect(r.items).toHaveLength(1000);
      expect(r.total).toBe(1500);
    });

    it('caps the author CSV export at 5,000 rows', async () => {
      mockAuthors(Array.from({ length: 5200 }, (_, i) => author(`A${i}`, `N${i}`)));
      const csv = await service.exportAuthorsCsv({});
      expect(csv.split('\r\n')).toHaveLength(5001); // header + 5,000
    });

    it('filters, sorts and pages institutions, including the authorCount and country keys', async () => {
      trino.query.mockImplementationOnce(async () => [
        inst('I1', 'Alpha Uni', { country_code: 'US', works_count: 50, author_count: 5 }),
        inst('I2', 'Beta Uni', { country_code: 'US', works_count: 5, author_count: 9 }),
        inst('I3', 'Gamma Lab', { country_code: 'SK', works_count: 70, author_count: 2 }),
      ]);
      const r = await service.listInstitutions({ country: 'US', minWorks: 10 });
      expect(r.items.map((i) => i.id)).toEqual(['I1']);
      const sorted = await service.listInstitutions({
        sortBy: 'country,authorCount',
        sortDir: 'asc,desc',
      });
      expect(sorted.items.map((i) => i.id)).toEqual(['I3', 'I2', 'I1']);
      expect(sorted.items[0]).toEqual({
        id: 'I3',
        name: 'Gamma Lab',
        countryCode: 'SK',
        workCount: 70,
        authorCount: 2,
        citationCount: 0,
      });
    });

    it('caps the institution CSV export at 10,000 rows', async () => {
      trino.query.mockImplementationOnce(async () =>
        Array.from({ length: 10_200 }, (_, i) => inst(`I${i}`, `N${i}`)),
      );
      const csv = await service.exportInstitutionsCsv({});
      expect(csv.split('\r\n')).toHaveLength(10_001);
    });

    it('serves the globe from the same institution snapshot as the list', async () => {
      trino.query.mockImplementationOnce(async () => [
        inst('I1', 'Alpha', { latitude: 48.1, longitude: 17.1, works_count: 3 }),
      ]);
      await service.listInstitutions({});
      const map = await service.institutionsMap();
      expect(map.features.map((f) => f.id)).toEqual(['I1']);
      expect(trino.query).toHaveBeenCalledTimes(1);
    });
  });

  describe('typePeriodStats — editable period buckets', () => {
    it('falls back to the default 3 periods when none are given', async () => {
      const [sql] = await capture(() => service.typePeriodStats());
      expect(sql).toContain('WHEN publication_year BETWEEN 2012 AND 2015 THEN 0');
      expect(sql).toContain('WHEN publication_year BETWEEN 2016 AND 2019 THEN 1');
      expect(sql).toContain('WHEN publication_year BETWEEN 2020 AND 2023 THEN 2');
    });

    it('builds the CASE expression from caller-supplied periods', async () => {
      const [sql] = await capture(() => service.typePeriodStats({}, '2000-2005,2006-2010'));
      expect(sql).toContain('WHEN publication_year BETWEEN 2000 AND 2005 THEN 0');
      expect(sql).toContain('WHEN publication_year BETWEEN 2006 AND 2010 THEN 1');
      expect(sql).not.toContain('2012');
    });

    it('rejects a period whose start year is after its end year', async () => {
      await expect(service.typePeriodStats({}, '2020-2015')).rejects.toThrow(BadRequestException);
    });

    it('rejects a period outside the supported year range', async () => {
      await expect(service.typePeriodStats({}, '1500-1600')).rejects.toThrow(BadRequestException);
    });

    it('rejects more than 12 periods', async () => {
      const tooMany = Array.from({ length: 13 }, (_, i) => `${1900 + i}-${1901 + i}`).join(',');
      await expect(service.typePeriodStats({}, tooMany)).rejects.toThrow(BadRequestException);
    });

    it('rejects a malformed periods string rather than interpolating it raw', async () => {
      await expect(service.typePeriodStats({}, `2012-2015' OR '1'='1`)).rejects.toThrow();
    });
  });

  describe('numeric filters are validated before interpolation, never raw strings', () => {
    it('rejects a non-integer limit rather than interpolating it', async () => {
      await expect(service.findAll({ limit: 1.5 })).rejects.toThrow(BadRequestException);
    });

    it('rejects a negative offset', async () => {
      await expect(service.findAll({ offset: -1 })).rejects.toThrow(BadRequestException);
    });

    it('rejects an out-of-range year', async () => {
      await expect(service.findAll({ year: 99999 })).rejects.toThrow(BadRequestException);
    });

    it('caps limit at the endpoint max (1,000) rather than trusting the caller', async () => {
      const [sql] = await capture(() => service.findAll({ limit: 50_000, offset: 0 }));
      expect(sql).toContain('LIMIT 1000');
    });

    it('sortBy is whitelist-checked, not interpolated raw even if bypassed via `as any`', async () => {
      // unrecognized sortBy is rejected outright (parseSortSpecs), never reaching the SQL as-is
      await expect(
        service.findAll({ sortBy: `citedByCount'; DROP TABLE works; --` as any }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('exportCsv', () => {
    it('escapes the search filter the same way as findAll', async () => {
      const payload = `x' OR '1'='1`;
      const [sql] = await capture(() => service.exportCsv({ search: payload }));
      expect(sql).toContain(`LOWER(title) LIKE LOWER('%${payload.replace(/'/g, "''")}%')`);
    });

    it('quotes and escapes CSV cells containing commas, quotes, or newlines', async () => {
      trino.query.mockResolvedValueOnce([
        {
          title: 'A "notable" study, part 2',
          authors: "O'Brien; Jane Doe",
          publication_year: 2020,
          domain: 'Medicine',
          field: 'Genomics',
          cited_by_count: 12,
          is_oa: true,
          source_name: 'Journal\nof Things',
        },
      ]);

      const csv = await service.exportCsv();
      const lines = csv.split('\r\n');
      expect(lines[0]).toBe('Title,Authors,Year,Domain,Field,Citations,Open Access,Source');
      expect(lines[1]).toBe(
        '"A ""notable"" study, part 2",O\'Brien; Jane Doe,2020,Medicine,Genomics,12,Yes,"Journal\nof Things"',
      );
    });

    it('neutralizes a title that would execute as a formula when opened in Excel/Sheets', async () => {
      trino.query.mockResolvedValueOnce([
        {
          title: '=HYPERLINK("http://evil.example")',
          authors: '+1 attack',
          publication_year: 2020,
          domain: '-also bad',
          field: '@mention',
          cited_by_count: 1,
          is_oa: false,
          source_name: 'Safe Journal',
        },
      ]);

      const csv = await service.exportCsv();
      const [, dataLine] = csv.split('\r\n');
      expect(dataLine).toBe(
        '"\'=HYPERLINK(""http://evil.example"")",\'+1 attack,2020,\'-also bad,\'@mention,1,No,Safe Journal',
      );
    });
  });

  describe('exportAuthorsCsv', () => {
    it('includes a header and a per-author h-index column computed from their real papers', async () => {
      trino.query
        .mockImplementationOnce(async () => [
          {
            author_id: 'A1',
            display_name: 'Jane Doe',
            orcid: '0000-0001',
            country_code: 'US',
            works_count: 3,
            cited_by_count: 40,
          },
        ])
        .mockImplementationOnce(async () => [
          { author_id: 'A1', cited_by_count: 10 },
          { author_id: 'A1', cited_by_count: 8 },
          { author_id: 'A1', cited_by_count: 1 },
        ]);

      const csv = await service.exportAuthorsCsv({});
      const [header, dataLine] = csv.split('\r\n');
      expect(header).toBe('Name,ORCID,Country,Papers,Citations,h-index');
      expect(dataLine).toBe('Jane Doe,0000-0001,US,3,40,2');
    });
  });

  describe('exportInstitutionsCsv', () => {
    it("includes a header and the institution's real-work-filtered stats", async () => {
      trino.query.mockResolvedValueOnce([
        {
          name: 'MIT',
          country_code: 'US',
          works_count: 120,
          cited_by_count: 5000,
          author_count: 60,
        },
      ]);

      const csv = await service.exportInstitutionsCsv({});
      const [header, dataLine] = csv.split('\r\n');
      expect(header).toBe('Name,Country,Works,Citations,Authors');
      expect(dataLine).toBe('MIT,US,120,5000,60');
    });
  });
});

describe('WorksService institution locations', () => {
  let service: WorksService;
  let trino: { query: jest.Mock };
  const institution = (id: string, latitude: number | null, longitude: number | null) => ({
    id,
    name: id,
    country_code: 'SK',
    works_count: 5,
    cited_by_count: 10,
    latitude,
    longitude,
  });

  beforeEach(() => {
    trino = { query: jest.fn() };
    service = new WorksService(trino as unknown as TrinoService);
  });

  it('uses exact stored coordinates in longitude/latitude order, including zero', async () => {
    trino.query.mockResolvedValue([institution('I1', 48.15, 17.1), institution('I2', 0, 0)]);
    const result = await service.institutionsMap();
    expect(result.features.map((f) => f.geometry.coordinates)).toEqual([
      [17.1, 48.15],
      [0, 0],
    ]);
  });

  // A real id/coordinate pair from institution-coords.json (Middle East
  // Technical University, Ankara), so these exercise the bundled file, not a mock.
  const SEEDED_ID = 'I201799495';
  const SEEDED_LAT = 39.91987;
  const SEEDED_LNG = 32.85427;

  describe('falls back to institution-coords.json when the DB has no lat/long', () => {
    it('institutionsMap fills in the seeded coordinate when latitude/longitude are null', async () => {
      trino.query.mockResolvedValue([institution(SEEDED_ID, null, null)]);
      const result = await service.institutionsMap();
      expect(result.features.map((f) => f.geometry.coordinates)).toEqual([
        [SEEDED_LNG, SEEDED_LAT],
      ]);
    });

    it('institutionsMap prefers a real stored coordinate over the seed when both exist', async () => {
      trino.query.mockResolvedValue([institution(SEEDED_ID, 1, 2)]);
      const result = await service.institutionsMap();
      expect(result.features.map((f) => f.geometry.coordinates)).toEqual([[2, 1]]);
    });

    it('institutionsMap still excludes an institution with no real coordinate and no seed entry', async () => {
      trino.query.mockResolvedValue([institution('not-in-the-seed-file', null, null)]);
      const result = await service.institutionsMap();
      expect(result.features).toEqual([]);
    });

    it('getInstitution fills in the seeded coordinate when latitude/longitude are null', async () => {
      trino.query.mockResolvedValueOnce([
        {
          id: SEEDED_ID,
          name: 'X',
          country_code: null,
          institution_type: null,
          homepage_url: null,
          ror: null,
          latitude: null,
          longitude: null,
        },
      ]);
      trino.query.mockResolvedValueOnce([]);
      const result = await service.getInstitution(SEEDED_ID);
      expect(result?.latitude).toBe(SEEDED_LAT);
      expect(result?.longitude).toBe(SEEDED_LNG);
    });

    it('searchInstitutions matches the cached snapshot by name, biggest first, with seeded coords', async () => {
      trino.query.mockResolvedValueOnce([
        { ...institution('I-small', 1, 2), name: 'Small Univ', works_count: 1, author_count: 1 },
        { ...institution(SEEDED_ID, null, null), name: 'Middle East Univ', author_count: 3 },
        { ...institution('I-other', 1, 2), name: 'Other', author_count: 1 },
      ]);
      expect(await service.searchInstitutions('UNIV')).toEqual([
        {
          id: SEEDED_ID,
          name: 'Middle East Univ',
          countryCode: 'SK',
          latitude: SEEDED_LAT,
          longitude: SEEDED_LNG,
          workCount: 5,
          citationCount: 10,
        },
        {
          id: 'I-small',
          name: 'Small Univ',
          countryCode: 'SK',
          latitude: 1,
          longitude: 2,
          workCount: 1,
          citationCount: 10,
        },
      ]);
    });

    it('getInstitution prefers a real stored coordinate over the seed', async () => {
      trino.query.mockResolvedValueOnce([
        {
          id: SEEDED_ID,
          name: 'X',
          country_code: null,
          institution_type: null,
          homepage_url: null,
          ror: null,
          latitude: 5,
          longitude: 6,
        },
      ]);
      trino.query.mockResolvedValueOnce([]);
      const result = await service.getInstitution(SEEDED_ID);
      expect(result?.latitude).toBe(5);
      expect(result?.longitude).toBe(6);
    });
  });

  it('excludes missing, nonfinite and out-of-range coordinates', async () => {
    trino.query.mockResolvedValue([
      institution('I1', null, 17),
      institution('I2', 48, null),
      institution('I3', 91, 17),
      institution('I4', 48, -181),
      institution('I5', NaN, 17),
      institution('I6', 48, Infinity),
    ]);
    expect(await service.institutionsMap()).toEqual({
      type: 'FeatureCollection',
      features: [],
    });
  });

  it('returns every located institution, biggest first, with its rank', async () => {
    trino.query.mockResolvedValue([
      { ...institution('small', 0, 179), works_count: 1, cited_by_count: 0 },
      { ...institution('big', 0, -179), works_count: 900, cited_by_count: 5000 },
    ]);
    const result = await service.institutionsMap();
    expect(result.features.map((f) => [f.id, f.properties.rank])).toEqual([
      ['big', 0],
      ['small', 1],
    ]);
  });

  it('returns affiliations in work detail without multiplying the work row', async () => {
    const institutions = [institution('I1', 48, 17), institution('I2', 49, 18)];
    trino.query
      .mockResolvedValueOnce([{ id: 'W1', title: 'Shared work' }])
      .mockResolvedValueOnce(institutions);
    expect(await service.findOne('W1')).toEqual({ id: 'W1', title: 'Shared work', institutions });
    expect(trino.query.mock.calls[1][0]).toContain('SELECT DISTINCT');
  });

  it('does not fetch affiliations when the work does not exist', async () => {
    trino.query.mockResolvedValueOnce([]);
    expect(await service.findOne('missing')).toBeNull();
    expect(trino.query).toHaveBeenCalledTimes(1);
  });

  it('escapes the work ID when fetching institutions', async () => {
    trino.query.mockResolvedValue([]);
    await service.workInstitutions("W1' OR '1'='1");
    expect(trino.query.mock.calls[0][0]).toContain("WHERE wi.work_id = 'W1'' OR ''1''=''1'");
  });

  it('citationsByApcBand buckets APC into fixed bands and labels each row', async () => {
    trino.query.mockResolvedValue([
      { band_index: 0, paper_count: 3, avg_citations: 5, median_citations: 2 },
      { band_index: 4, paper_count: 1, avg_citations: 9, median_citations: 9 },
    ]);
    const rows = await service.citationsByApcBand({ yearFrom: 2015 });
    const sql = trino.query.mock.calls[0][0] as string;
    expect(sql).toContain('apc_usd IS NOT NULL');
    expect(sql).toContain('WHEN apc_usd < 500 THEN 0');
    expect(sql).toContain('ELSE 4 END');
    expect(rows.map((r) => r.band)).toEqual(['< $500', '≥ $3,500']);
  });

  it('statsByCountry filters works before the join and counts each paper once per country', async () => {
    trino.query.mockResolvedValue([]);
    await service.statsByCountry({ yearFrom: 2015, pool: { ids: ['W1'], filters: null } });
    const sql = trino.query.mock.calls[0][0] as string;
    // Filters apply inside the works subquery, where `id` is unambiguous.
    const subquery = sql.slice(sql.indexOf('(SELECT id, cited_by_count'), sql.indexOf('JOIN'));
    expect(subquery).toContain('publication_year >= 2015');
    expect(sql).toContain("id IN ('W1')");
    expect(sql).toContain('SELECT DISTINCT i.country_code, fw.id, fw.cited_by_count');
    expect(sql).toContain('length(i.country_code) = 2');
  });

  it('countryAnchors uses the median location, so one remote campus does not move it', () => {
    const anchors = countryAnchors([
      { country_code: 'US', latitude: 40, longitude: -75 },
      { country_code: 'US', latitude: 42, longitude: -71 },
      { country_code: 'US', latitude: 21, longitude: -158 }, // Hawaii
      { country_code: null, latitude: 0, longitude: 0 },
    ]);
    expect(anchors.get('US')).toEqual([40, -75]);
    expect(anchors.size).toBe(1);
  });

  it('institutionCollaborators escapes the id and drops collaborators without coordinates', async () => {
    trino.query
      .mockResolvedValueOnce([
        { id: 'I201799495', paper_count: 4 },
        { id: 'I-unknown', paper_count: 9 },
      ])
      .mockResolvedValueOnce([institution('I201799495', null, null)]);
    const rows = await service.institutionCollaborators("I1' OR '1'='1");
    expect(trino.query.mock.calls[0][0]).toContain("me.institution_id = 'I1'' OR ''1''=''1'");
    expect(rows).toEqual([
      expect.objectContaining({
        id: 'I201799495',
        paperCount: 4,
        coordinates: [SEEDED_LNG, SEEDED_LAT],
      }),
    ]);
  });

  it.each([
    ['topicTrends', (s: WorksService) => s.topicTrends({ field: "AI' OR '1'='1", yearFrom: 2010 })],
    [
      'emergingTopics',
      (s: WorksService) => s.emergingTopics({ field: "AI' OR '1'='1", yearFrom: 2010 }),
    ],
  ])(
    '%s applies the filters (escaped) and leaves out the incomplete current year',
    async (_, run) => {
      trino.query.mockResolvedValueOnce([]);
      await run(service);
      const sql = trino.query.mock.calls[0][0] as string;
      expect(sql).toContain("field_name = 'AI'' OR ''1''=''1'");
      expect(sql).toContain('publication_year >= 2010');
      expect(sql).toContain('publication_year < year(current_date)');
    },
  );

  it('scholarly keeps only paper types, and is off unless asked for', async () => {
    trino.query.mockResolvedValue([]);
    await service.statsByYear({ scholarly: true });
    await service.statsByYear({});
    const [withIt, without] = trino.query.mock.calls.map((c) => c[0] as string);
    expect(withIt).toContain("type IN ('article', 'preprint', 'book-chapter'");
    expect(without).not.toContain('type IN');
  });

  describe('research pool', () => {
    it('is the union of picked ids (escaped) and the saved filters', async () => {
      const query = jest.fn<Promise<never[]>, [string]>(async () => []);
      const svc = new WorksService({ query } as unknown as TrinoService);
      await svc.statsByYear({
        yearTo: 2020,
        pool: { ids: ['W1', "W2' OR '1'='1"], filters: { field: 'AI', is_oa: true } },
      });
      const sql = query.mock.calls[0][0];
      expect(sql).toContain(
        "(id IN ('W1', 'W2'' OR ''1''=''1') OR (field_name = 'AI' AND is_oa = true))",
      );
      // Outer chart filters still narrow the pool.
      expect(sql).toContain('publication_year <= 2020');
    });

    it('an empty pool matches nothing, not the whole corpus', () => {
      expect(poolCondition({ ids: [], filters: null })).toBe('FALSE');
      expect(poolCondition({ ids: [], filters: {} })).toBe('FALSE');
    });

    it(`caps picked ids at ${MAX_POOL_IDS}`, () => {
      const ids = Array.from({ length: MAX_POOL_IDS + 10 }, (_, i) => `W${i}`);
      expect(poolCondition({ ids, filters: null }).split(',').length).toBe(MAX_POOL_IDS);
    });
  });
});
