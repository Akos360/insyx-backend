import { BadRequestException, NotFoundException } from '@nestjs/common';
import { RESEARCH_SERIES, ResearchService, normalizeFilters } from './research.service';
import type { WorksService } from '../works/works.service';

// Hand-built mocks, matching the repo's test style (see CLAUDE.md "Testing convention").
function makeService() {
  const researches = {
    findOne: jest.fn(),
    find: jest.fn(),
    save: jest.fn(async (r: unknown) => r),
    create: jest.fn((r: unknown) => r),
    remove: jest.fn(),
    update: jest.fn(),
  };
  const items = {
    findOne: jest.fn(),
    find: jest.fn(async () => []),
    count: jest.fn(async () => 0),
    save: jest.fn(async (r: unknown) => ({ id: 'item-1', ...(r as object) })),
    create: jest.fn((r: unknown) => r),
    remove: jest.fn(),
  };
  const shares = {
    find: jest.fn(async () => []),
    findOne: jest.fn(async () => null),
    save: jest.fn(async (r: unknown) => r),
    create: jest.fn((r: unknown) => r),
    delete: jest.fn(),
  };
  const works = {
    statsByYear: jest.fn(async () => []),
    statsByField: jest.fn(async () => []),
    statsByType: jest.fn(async () => []),
    statsByCountry: jest.fn(async () => []),
    scatterSample: jest.fn(async () => []),
    oaRatioByYear: jest.fn(async () => []),
    typePeriodStats: jest.fn(async () => []),
    apcByPublisher: jest.fn(async () => []),
    citationsByApcBand: jest.fn(async () => []),
    topicTrends: jest.fn(async () => []),
    emergingTopics: jest.fn(async () => []),
    poolWorks: jest.fn(async () => ({ total: 0, items: [] })),
    poolInstitutions: jest.fn(async () => []),
    poolIds: jest.fn(async () => [] as string[]),
  };
  const users = {
    findByEmail: jest.fn<Promise<unknown>, [string]>(async () => null),
    findById: jest.fn(async () => ({ id: 'u1', email: 'owner@example.test' })),
  };
  const service = new ResearchService(
    researches as never,
    items as never,
    shares as never,
    works as unknown as WorksService,
    users as never,
  );
  return { service, researches, items, shares, works, users };
}

const mine = { id: 'r1', userId: 'u1', name: 'AI ethics', filters: { field: 'AI' } };

describe('ResearchService', () => {
  it("returns 404 for another user's research when it isn't shared with them", async () => {
    const { service, researches } = makeService();
    researches.findOne.mockResolvedValue(mine);
    await expect(service.detail('u2', 'r1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('lets a user it is shared with read it as a viewer, but not change it', async () => {
    const { service, researches, shares } = makeService();
    researches.findOne.mockImplementation(async ({ where }: { where: { userId?: string } }) =>
      where.userId && where.userId !== 'u1' ? null : mine,
    );
    shares.findOne.mockResolvedValue({ researchId: 'r1', userId: 'u2' } as never);
    await expect(service.detail('u2', 'r1')).resolves.toMatchObject({
      role: 'viewer',
      ownerEmail: 'owner@example.test',
    });
    await expect(service.update('u2', 'r1', { name: 'mine now' })).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('adding an already saved item returns it instead of duplicating', async () => {
    const { service, researches, items } = makeService();
    researches.findOne.mockResolvedValue(mine);
    const existing = { id: 'i1', kind: 'work', refId: 'W1' };
    items.findOne.mockResolvedValue(existing);
    await expect(
      service.addItem('u1', 'r1', { kind: 'work', refId: 'W1', label: 'Paper' }),
    ).resolves.toBe(existing);
    expect(items.save).not.toHaveBeenCalled();
  });

  it('refuses more hand-picked papers than the pool cap', async () => {
    const { service, researches, items } = makeService();
    researches.findOne.mockResolvedValue(mine);
    items.findOne.mockResolvedValue(null);
    items.count.mockResolvedValue(5000);
    await expect(
      service.addItem('u1', 'r1', { kind: 'work', refId: 'W9', label: 'P' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('charts the pool: picked works + saved filters, narrowed by the chart filters', async () => {
    const { service, researches, items, works } = makeService();
    researches.findOne.mockResolvedValue(mine);
    items.find.mockResolvedValue([{ refId: 'W1' }, { refId: 'W2' }] as never);
    await service.stats('u1', 'r1', 'by-year', { yearFrom: 2015 });
    expect(works.statsByYear).toHaveBeenCalledWith(
      expect.objectContaining({
        yearFrom: 2015,
        pool: { ids: ['W1', 'W2'], filters: { field: 'AI' } },
      }),
    );
  });

  it('marks saved institutions on the map rows', async () => {
    const { service, researches, items, works } = makeService();
    researches.findOne.mockResolvedValue(mine);
    items.find.mockResolvedValueOnce([] as never).mockResolvedValueOnce([{ refId: 'I1' }] as never);
    works.poolInstitutions.mockResolvedValue([{ id: 'I1' }, { id: 'I2' }] as never);
    const rows = await service.institutions('u1', 'r1');
    expect(rows.map((r) => r.saved)).toEqual([true, false]);
  });
});

describe('ResearchService freeze and share', () => {
  it('freezes the current pool and hides the id list from responses', async () => {
    const { service, researches, works } = makeService();
    researches.findOne.mockResolvedValue({ ...mine, frozenIds: null });
    works.poolIds.mockResolvedValue(['W1', 'W2']);
    const out = await service.freeze('u1', 'r1');
    expect(out).toMatchObject({ frozenCount: 2 });
    expect(out).not.toHaveProperty('frozenIds');
  });

  it('refuses to freeze a pool larger than the cap', async () => {
    const { service, researches, works } = makeService();
    researches.findOne.mockResolvedValue({ ...mine, frozenIds: null });
    works.poolIds.mockResolvedValue(Array.from({ length: 5001 }, (_, i) => `W${i}`));
    await expect(service.freeze('u1', 'r1')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a frozen pool is its snapshot only, and its papers and filters are locked', async () => {
    const { service, researches, works } = makeService();
    researches.findOne.mockResolvedValue({ ...mine, frozenIds: ['W7'] });
    await service.stats('u1', 'r1', 'by-year', {});
    expect(works.statsByYear).toHaveBeenCalledWith(
      expect.objectContaining({ pool: { ids: ['W7'], filters: null } }),
    );
    await expect(
      service.addItem('u1', 'r1', { kind: 'work', refId: 'W9', label: 'P' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.update('u1', 'r1', { filters: { field: 'X' } })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('sharing needs an existing account that is not the owner', async () => {
    const { service, researches, users } = makeService();
    researches.findOne.mockResolvedValue(mine);
    await expect(service.share('u1', 'r1', 'nobody@example.test')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    users.findByEmail.mockResolvedValue({ id: 'u1', email: 'me@example.test' });
    await expect(service.share('u1', 'r1', 'me@example.test')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});

describe('ResearchService series and shares', () => {
  const method: Record<(typeof RESEARCH_SERIES)[number], string> = {
    'by-year': 'statsByYear',
    'by-field': 'statsByField',
    'by-type': 'statsByType',
    'by-country': 'statsByCountry',
    scatter: 'scatterSample',
    'oa-ratio': 'oaRatioByYear',
    'type-period': 'typePeriodStats',
    apc: 'apcByPublisher',
    'apc-citations': 'citationsByApcBand',
    'topic-trends': 'topicTrends',
    'emerging-topics': 'emergingTopics',
  };

  it.each(RESEARCH_SERIES)('series %s calls its WorksService method with the pool', async (s) => {
    const { service, researches, works } = makeService();
    researches.findOne.mockResolvedValue(mine);
    await service.stats('u1', 'r1', s, { limit: 50, periods: '2000-2010' });
    const fn = (works as unknown as Record<string, jest.Mock>)[method[s]];
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn.mock.calls[0][0]).toMatchObject({ pool: { ids: [], filters: { field: 'AI' } } });
  });

  it('lists shares with the account email and name', async () => {
    const { service, researches, shares } = makeService();
    researches.findOne.mockResolvedValue(mine);
    const at = new Date();
    shares.find.mockResolvedValue([
      { userId: 'u2', user: { email: 'b@example.test', name: 'B' }, createdAt: at },
      { userId: 'u3', createdAt: at },
    ] as never);
    await expect(service.listShares('u1', 'r1')).resolves.toEqual([
      { userId: 'u2', email: 'b@example.test', name: 'B', createdAt: at },
      { userId: 'u3', email: '', name: null, createdAt: at },
    ]);
  });

  it('unshare deletes only that recipient of that research', async () => {
    const { service, researches, shares } = makeService();
    researches.findOne.mockResolvedValue(mine);
    await service.unshare('u1', 'r1', 'u2');
    expect(shares.delete).toHaveBeenCalledWith({ researchId: 'r1', userId: 'u2' });
  });

  it('a missing item is a 404, and removing a non-work item ignores the freeze', async () => {
    const { service, researches, items } = makeService();
    researches.findOne.mockResolvedValue({ ...mine, frozenIds: ['W1'] });
    items.findOne.mockResolvedValueOnce(null);
    await expect(service.removeItem('u1', 'r1', 'i9')).rejects.toBeInstanceOf(NotFoundException);
    items.findOne.mockResolvedValueOnce({ id: 'i1', kind: 'author' });
    await expect(service.removeItem('u1', 'r1', 'i1')).resolves.toEqual({ success: true });
  });
});

describe('normalizeFilters', () => {
  it('drops empty values and returns null when nothing is left', () => {
    expect(normalizeFilters({ field: '', search: '  ' })).toBeNull();
    expect(normalizeFilters({ yearFrom: 2010, search: ' llm ' })).toEqual({
      yearFrom: 2010,
      search: 'llm',
    });
  });

  it('rejects an inverted year range', () => {
    expect(() => normalizeFilters({ yearFrom: 2020, yearTo: 2010 })).toThrow(BadRequestException);
  });
});
