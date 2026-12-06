import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { CacheModule } from '@nestjs/cache-manager';
import { JwtService } from '@nestjs/jwt';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import type { App } from 'supertest/types';
import { WorksController } from './works.controller';
import { WorksService } from './works.service';
import { WorksCacheInterceptor } from './works-cache.interceptor';
import { AuthGuard } from '../auth/auth.guard';
import { LruMap } from '../common/lru-map';

describe('WorksController requires a logged-in user', () => {
  let app: INestApplication<App>;
  const jwt = { verifyAsync: jest.fn() };
  const service = {
    health: jest.fn().mockResolvedValue({ ok: true }),
    summary: jest.fn().mockResolvedValue({ works: 1 }),
  };

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [CacheModule.register({ ttl: 60_000, stores: new LruMap(10) })],
      controllers: [WorksController],
      providers: [
        { provide: WorksService, useValue: service },
        { provide: JwtService, useValue: jwt },
        WorksCacheInterceptor,
        AuthGuard,
      ],
    }).compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    await app.init();
  });

  afterAll(() => app.close());

  it('rejects a data request without a session', async () => {
    await request(app.getHttpServer()).get('/works/summary').expect(401);
    expect(service.summary).not.toHaveBeenCalled();
  });

  it('serves a data request with a valid access cookie', async () => {
    jwt.verifyAsync.mockResolvedValueOnce({ sub: 'u1', email: 'a@b.c', type: 'access' });
    await request(app.getHttpServer())
      .get('/works/summary')
      .set('Cookie', 'access_token=valid')
      .expect(200);
  });

  it('does not serve a cached response to a request without a session', async () => {
    // the previous test cached /works/summary; the guard must still run first
    await request(app.getHttpServer()).get('/works/summary').expect(401);
  });

  it('keeps the health check public', async () => {
    await request(app.getHttpServer()).get('/works/health').expect(200);
  });
});
