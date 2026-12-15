import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { Response } from 'express';
import { WorksController } from './works.controller';
import { WorksService } from './works.service';
import { SearchQueryDto } from './dto/search-query.dto';

describe('WorksController', () => {
  let works: Record<string, jest.Mock>;
  let controller: WorksController;

  beforeEach(() => {
    works = {
      findAll: jest.fn(),
      exportCsv: jest.fn().mockResolvedValue('a,b'),
      searchAuthors: jest.fn(),
      listInstitutions: jest.fn(),
      searchInstitutions: jest.fn(),
      getInstitution: jest.fn(),
      institutionWorks: jest.fn(),
      authorDetail: jest.fn(),
    };
    controller = new WorksController(works as unknown as WorksService);
  });

  it('findAll maps the query DTO and defaults limit/offset', async () => {
    await controller.findAll({ search: 'ai', year: 2020, is_oa: true, sortBy: 'year' });
    expect(works.findAll).toHaveBeenCalledWith(
      expect.objectContaining({
        search: 'ai',
        year: 2020,
        is_oa: true,
        sortBy: 'year',
        limit: 50,
        offset: 0,
      }),
    );
  });

  it('exportCsv sends the CSV as an attachment', async () => {
    const res = { setHeader: jest.fn(), send: jest.fn() };
    await controller.exportCsv({ field: 'CS' }, res as unknown as Response);
    expect(works.exportCsv).toHaveBeenCalledWith(expect.objectContaining({ field: 'CS' }));
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'text/csv; charset=utf-8');
    expect(res.send).toHaveBeenCalledWith('a,b');
  });

  it('searchAuthors and listInstitutions pass filters and paging through', async () => {
    await controller.searchAuthors({ search: 'x', country: 'SK', limit: 10, offset: 20 });
    expect(works.searchAuthors).toHaveBeenCalledWith(
      expect.objectContaining({ search: 'x', country: 'SK', limit: 10, offset: 20 }),
    );
    await controller.listInstitutions({ minWorks: 5 });
    expect(works.listInstitutions).toHaveBeenCalledWith(
      expect.objectContaining({ minWorks: 5, limit: 50, offset: 0 }),
    );
  });

  it('id routes pass the path id and paging through', async () => {
    await controller.getInstitution('I1');
    expect(works.getInstitution).toHaveBeenCalledWith('I1');
    await controller.institutionWorks('I1', { limit: 5, offset: 10 });
    expect(works.institutionWorks).toHaveBeenCalledWith('I1', { limit: 5, offset: 10 });
    await controller.authorDetail('A1', {});
    expect(works.authorDetail).toHaveBeenCalledWith('A1', { limit: undefined, offset: undefined });
  });

  it('searchInstitutions passes q through', async () => {
    await controller.searchInstitutions({ q: 'oxford' });
    expect(works.searchInstitutions).toHaveBeenCalledWith('oxford');
  });
});

describe('SearchQueryDto', () => {
  it.each([{}, { q: '' }, { q: '   ' }])('rejects a missing or blank q: %j', async (input) => {
    expect((await validate(plainToInstance(SearchQueryDto, input))).length).toBeGreaterThan(0);
  });

  it('accepts and trims a real q', async () => {
    const dto = plainToInstance(SearchQueryDto, { q: '  oxford ' });
    expect(await validate(dto)).toHaveLength(0);
    expect(dto.q).toBe('oxford');
  });
});
