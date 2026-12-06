import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { CacheModule } from '@nestjs/cache-manager';
import { LruMap } from '../common/lru-map';
import request from 'supertest';
import type { App } from 'supertest/types';
import { WorksController } from './works.controller';
import { WorksService } from './works.service';
import { WorksCacheInterceptor } from './works-cache.interceptor';
import { AuthGuard } from '../auth/auth.guard';

describe('WorksController response caching', () => {
  let app: INestApplication<App>;
  let service: { [K in keyof WorksService]?: jest.Mock };

  beforeEach(async () => {
    service = {
      health: jest.fn().mockResolvedValue({ ok: true }),
      summary: jest.fn().mockResolvedValue({ works: 1 }),
      institutionsMap: jest.fn().mockResolvedValue({ type: 'FeatureCollection', features: [] }),
      exportCsv: jest.fn().mockResolvedValue('id,title\n1,Example'),
      exportAuthorsCsv: jest.fn().mockResolvedValue('Name\nJane Doe'),
      exportInstitutionsCsv: jest.fn().mockResolvedValue('Name\nMIT'),
      // Only mocked to prove the routing-order assertions below: a request to
      // .../authors/export or .../institutions/export must hit the export
      // method, never get swallowed by the generic :authorId/:id route as if
      // "export" were an id.
      authorDetail: jest.fn().mockResolvedValue(null),
      getInstitution: jest.fn().mockResolvedValue(null),
    };

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [CacheModule.register({ ttl: 5 * 60 * 1000, stores: new LruMap(500) })],
      controllers: [WorksController],
      providers: [{ provide: WorksService, useValue: service }, WorksCacheInterceptor],
    })
      // login is covered by works-auth.integration.spec.ts; this suite is about caching
      .overrideGuard(AuthGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = moduleFixture.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('serves a second identical request to a cacheable endpoint from cache, without calling the service again', async () => {
    await request(app.getHttpServer()).get('/works/summary').expect(200);
    await request(app.getHttpServer()).get('/works/summary').expect(200);
    expect(service.summary).toHaveBeenCalledTimes(1);
  });

  it('caches each distinct query string separately, not the bare route', async () => {
    await request(app.getHttpServer())
      .get('/works/institutions/map?zoom=1&minLng=-10&maxLng=10&minLat=-10&maxLat=10')
      .expect(200);
    await request(app.getHttpServer())
      .get('/works/institutions/map?zoom=5&minLng=-10&maxLng=10&minLat=-10&maxLat=10')
      .expect(200);
    expect(service.institutionsMap).toHaveBeenCalledTimes(2);
  });

  it('never caches /works/health — it must reflect the live Trino connection on every call', async () => {
    await request(app.getHttpServer()).get('/works/health').expect(200);
    await request(app.getHttpServer()).get('/works/health').expect(200);
    expect(service.health).toHaveBeenCalledTimes(2);
  });

  it('never caches /works/export — it streams via a manually-controlled Response, and still returns the real CSV body both times', async () => {
    const first = await request(app.getHttpServer()).get('/works/export').expect(200);
    const second = await request(app.getHttpServer()).get('/works/export').expect(200);
    expect(service.exportCsv).toHaveBeenCalledTimes(2);
    expect(first.text).toBe('id,title\n1,Example');
    expect(second.text).toBe('id,title\n1,Example');
  });

  it("never caches /works/authors/export, and the route isn't shadowed by authors/:authorId", async () => {
    const first = await request(app.getHttpServer()).get('/works/authors/export').expect(200);
    const second = await request(app.getHttpServer()).get('/works/authors/export').expect(200);
    expect(service.exportAuthorsCsv).toHaveBeenCalledTimes(2);
    expect(service.authorDetail).not.toHaveBeenCalled();
    expect(first.text).toBe('Name\nJane Doe');
    expect(second.text).toBe('Name\nJane Doe');
  });

  it("never caches /works/institutions/export, and the route isn't shadowed by institutions/:id", async () => {
    const first = await request(app.getHttpServer()).get('/works/institutions/export').expect(200);
    const second = await request(app.getHttpServer()).get('/works/institutions/export').expect(200);
    expect(service.exportInstitutionsCsv).toHaveBeenCalledTimes(2);
    expect(service.getInstitution).not.toHaveBeenCalled();
    expect(first.text).toBe('Name\nMIT');
    expect(second.text).toBe('Name\nMIT');
  });
});
