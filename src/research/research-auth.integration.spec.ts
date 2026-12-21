import { randomUUID } from 'crypto';
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FindOperator } from 'typeorm';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import type { App } from 'supertest/types';
import { ResearchController } from './research.controller';
import { ResearchService } from './research.service';
import { Research, ResearchItem, ResearchShare } from './research.entity';
import { AuthGuard } from '../auth/auth.guard';
import { UsersService } from '../users/users.service';
import { WorksService } from '../works/works.service';

type Row = Record<string, unknown>;

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, v]) =>
    v instanceof FindOperator && v.type === 'in'
      ? (v.value as unknown[]).includes(row[k])
      : row[k] === v,
  );
}

// Just the TypeORM calls ResearchService makes, over an array, so the real service runs end to end.
function memoryRepo(relate: (row: Row) => Row = (r) => r) {
  let rows: Row[] = [];
  return {
    get rows() {
      return rows;
    },
    reset: () => (rows = []),
    create: (r: Row) => ({ ...r }),
    find: async (o: { where?: Row } = {}) => rows.filter((r) => matches(r, o.where)).map(relate),
    findOne: async (o: { where: Row }) => rows.find((r) => matches(r, o.where)) ?? null,
    count: async (o: { where: Row }) => rows.filter((r) => matches(r, o.where)).length,
    save: async (r: Row) => {
      const now = new Date();
      const saved = {
        createdAt: now,
        addedAt: now,
        ...r,
        id: r.id ?? randomUUID(),
        updatedAt: now,
      };
      rows = [...rows.filter((x) => x.id === undefined || x.id !== saved.id), saved];
      return saved;
    },
    remove: async (r: Row) => void (rows = rows.filter((x) => x !== r && x.id !== r.id)),
    delete: async (where: Row) => void (rows = rows.filter((x) => !matches(x, where))),
    update: async (where: Row, patch: Row) =>
      rows.filter((x) => matches(x, where)).forEach((x) => Object.assign(x, patch)),
    // list()'s per-kind item counts.
    createQueryBuilder() {
      let ids: unknown[] = [];
      const qb = {
        select: () => qb,
        addSelect: () => qb,
        groupBy: () => qb,
        addGroupBy: () => qb,
        where: (_: string, p: { ids: unknown[] }) => ((ids = p.ids), qb),
        getRawMany: async () => {
          const counts = new Map<string, number>();
          for (const r of rows.filter((x) => ids.includes(x.researchId))) {
            const key = `${r.researchId as string}|${r.kind as string}`;
            counts.set(key, (counts.get(key) ?? 0) + 1);
          }
          return [...counts].map(([key, count]) => {
            const [researchId, kind] = key.split('|');
            return { researchId, kind, count: String(count) };
          });
        },
      };
      return qb;
    },
  };
}

const A = { id: randomUUID(), email: 'owner@example.test', name: 'Owner' };
const B = { id: randomUUID(), email: 'stranger@example.test', name: 'Stranger' };
const C = { id: randomUUID(), email: 'viewer@example.test', name: 'Viewer' };
const accounts = [A, B, C];
const as = (u: { id: string }) => `access_token=${u.id}`;
// Rest parameters: a 3-arg callback on a 2-element row would make Jest wait for done().
type Call = [string, (id: string) => string, object?];

describe('ResearchController through the real guard, validation and service', () => {
  let app: INestApplication<App>;
  let http: () => ReturnType<typeof request>;
  const researches = memoryRepo();
  const items = memoryRepo();
  const shares = memoryRepo((s) => ({ ...s, user: accounts.find((u) => u.id === s.userId) }));
  // The test's access cookie is the user id; the guard trusts whatever verifyAsync returns.
  const jwt = {
    verifyAsync: jest.fn(async (token: string) => {
      const u = accounts.find((x) => x.id === token);
      if (!u) throw new Error('bad token');
      return { sub: u.id, email: u.email, type: 'access' };
    }),
  };
  const users = {
    findByEmail: jest.fn(async (email: string) => accounts.find((u) => u.email === email) ?? null),
    findById: jest.fn(async (id: string) => accounts.find((u) => u.id === id) ?? null),
  };
  const works = {
    poolWorks: jest.fn(async () => ({ total: 0, items: [] })),
    poolInstitutions: jest.fn(async () => []),
    poolIds: jest.fn(async () => ['W1', 'W2']),
    poolCitations: jest.fn(async () => []),
    statsByField: jest.fn(async () => [{ field: 'AI', count: 1 }]),
    exportCsv: jest.fn(async () => 'id,title\n'),
  };

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      controllers: [ResearchController],
      providers: [
        ResearchService,
        AuthGuard,
        { provide: JwtService, useValue: jwt },
        { provide: UsersService, useValue: users },
        { provide: WorksService, useValue: works },
        { provide: getRepositoryToken(Research), useValue: researches },
        { provide: getRepositoryToken(ResearchItem), useValue: items },
        { provide: getRepositoryToken(ResearchShare), useValue: shares },
      ],
    }).compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    // Same pipe options as main.ts.
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();
    http = () => request(app.getHttpServer());
  });

  afterAll(() => app.close());

  // A fresh research of A's with one saved work.
  let rid: string;
  let workItemId: string;
  beforeEach(async () => {
    researches.reset();
    items.reset();
    shares.reset();
    const created = await http()
      .post('/research')
      .set('Cookie', as(A))
      .send({ name: '  AI ethics  ', filters: { field: 'AI' } })
      .expect(201);
    rid = (created.body as { id: string }).id;
    const item = await http()
      .post(`/research/${rid}/items`)
      .set('Cookie', as(A))
      .send({ kind: 'work', refId: 'W1', label: 'Paper' })
      .expect(201);
    workItemId = (item.body as { id: string }).id;
  });

  it('needs a session', async () => {
    await http().get('/research').expect(401);
    await http().get(`/research/${rid}`).set('Cookie', 'access_token=forged').expect(401);
  });

  it('lets the owner read their research, with the name trimmed', async () => {
    const res = await http().get(`/research/${rid}`).set('Cookie', as(A)).expect(200);
    expect(res.body).toMatchObject({ name: 'AI ethics', role: 'owner', frozenCount: null });
    expect(res.body).not.toHaveProperty('frozenIds');
  });

  describe("another user can't reach someone else's research", () => {
    const anyUuid = randomUUID();
    const calls: Call[] = [
      ['get', (id) => `/research/${id}`],
      ['patch', (id) => `/research/${id}`, { name: 'mine now' }],
      ['delete', (id) => `/research/${id}`],
      ['post', (id) => `/research/${id}/items`, { kind: 'author', refId: 'A1', label: 'X' }],
      ['patch', (id) => `/research/${id}/items/${anyUuid}`, { note: 'x' }],
      ['delete', (id) => `/research/${id}/items/${anyUuid}`],
      ['get', (id) => `/research/${id}/works`],
      ['get', (id) => `/research/${id}/institutions`],
      ['get', (id) => `/research/${id}/stats/by-field`],
      ['post', (id) => `/research/${id}/freeze`],
      ['delete', (id) => `/research/${id}/freeze`],
      ['get', (id) => `/research/${id}/shares`],
      ['post', (id) => `/research/${id}/shares`, { email: B.email }],
      ['delete', (id) => `/research/${id}/shares/${B.id}`],
      ['get', (id) => `/research/${id}/export.csv`],
      ['get', (id) => `/research/${id}/citations`],
    ];

    it.each(calls)(
      '%s %s is a 404, as if it did not exist',
      async (...[method, path, body]: Call) => {
        const req = http()[method as 'get'](path(rid)).set('Cookie', as(B));
        await (body ? req.send(body) : req).expect(404);
      },
    );

    it("leaves the owner's research untouched and out of the stranger's list", async () => {
      for (const [method, path, body] of calls) {
        const req = http()[method as 'get'](path(rid)).set('Cookie', as(B));
        await (body ? req.send(body) : req);
      }
      expect(researches.rows).toHaveLength(1);
      expect(items.rows).toHaveLength(1);
      expect(shares.rows).toHaveLength(0);
      const list = await http().get('/research').set('Cookie', as(B)).expect(200);
      expect(list.body).toEqual([]);
    });
  });

  describe('a share recipient', () => {
    beforeEach(async () => {
      const res = await http()
        .post(`/research/${rid}/shares`)
        .set('Cookie', as(A))
        .send({ email: C.email.toUpperCase() })
        .expect(201);
      expect(res.body).toEqual({ userId: C.id, email: C.email, name: C.name });
    });

    it('sees it in their list and can read it as a viewer', async () => {
      const list = await http().get('/research').set('Cookie', as(C)).expect(200);
      expect(list.body).toEqual([
        expect.objectContaining({
          id: rid,
          role: 'viewer',
          ownerEmail: A.email,
          counts: { work: 1, author: 0, institution: 0 },
        }),
      ]);
      const detail = await http().get(`/research/${rid}`).set('Cookie', as(C)).expect(200);
      expect(detail.body).toMatchObject({ role: 'viewer', ownerEmail: A.email });
      await http().get(`/research/${rid}/works`).set('Cookie', as(C)).expect(200);
      await http().get(`/research/${rid}/stats/by-field`).set('Cookie', as(C)).expect(200);
      await http().get(`/research/${rid}/export.csv`).set('Cookie', as(C)).expect(200);
      await http().get(`/research/${rid}/citations`).set('Cookie', as(C)).expect(200);
    });

    it.each<Call>([
      ['patch', (id) => `/research/${id}`, { name: 'x' }],
      ['delete', (id) => `/research/${id}`],
      ['post', (id) => `/research/${id}/items`, { kind: 'work', refId: 'W9', label: 'P' }],
      ['delete', (id) => `/research/${id}/items/{item}`],
      ['post', (id) => `/research/${id}/freeze`],
      ['get', (id) => `/research/${id}/shares`],
      ['post', (id) => `/research/${id}/shares`, { email: B.email }],
      ['delete', (id) => `/research/${id}/shares/${C.id}`],
    ])('cannot %s %s', async (...[method, path, body]: Call) => {
      const url = path(rid).replace('{item}', workItemId);
      const req = http()[method as 'get'](url).set('Cookie', as(C));
      await (body ? req.send(body) : req).expect(404);
      expect(researches.rows[0]).toMatchObject({ name: 'AI ethics', frozenIds: null });
      expect(items.rows).toHaveLength(1);
      expect(shares.rows).toHaveLength(1);
    });

    it('loses access once the owner unshares', async () => {
      const list = await http().get(`/research/${rid}/shares`).set('Cookie', as(A)).expect(200);
      expect(list.body).toEqual([expect.objectContaining({ userId: C.id, email: C.email })]);
      await http().delete(`/research/${rid}/shares/${C.id}`).set('Cookie', as(A)).expect(200);
      await http().get(`/research/${rid}`).set('Cookie', as(C)).expect(404);
    });

    it('refuses sharing twice, with the owner, or with an unknown email', async () => {
      const share = (email: string) =>
        http().post(`/research/${rid}/shares`).set('Cookie', as(A)).send({ email });
      await share(C.email).expect(409);
      await share(A.email).expect(400);
      await share('nobody@example.test').expect(404);
    });
  });

  describe('freezing', () => {
    beforeEach(async () => {
      const res = await http().post(`/research/${rid}/freeze`).set('Cookie', as(A)).expect(201);
      expect(res.body).toMatchObject({ frozenCount: 2 });
      expect(res.body).not.toHaveProperty('frozenIds');
    });

    it('locks the paper pool but not the rest', async () => {
      await http()
        .post(`/research/${rid}/items`)
        .set('Cookie', as(A))
        .send({ kind: 'work', refId: 'W9', label: 'P' })
        .expect(400);
      await http().delete(`/research/${rid}/items/${workItemId}`).set('Cookie', as(A)).expect(400);
      await http()
        .patch(`/research/${rid}`)
        .set('Cookie', as(A))
        .send({ filters: { field: 'X' } })
        .expect(400);
      await http()
        .post(`/research/${rid}/items`)
        .set('Cookie', as(A))
        .send({ kind: 'author', refId: 'A1', label: 'Ada' })
        .expect(201);
      await http()
        .patch(`/research/${rid}`)
        .set('Cookie', as(A))
        .send({ name: 'Renamed', notes: 'n' })
        .expect(200);
    });

    it('charts the snapshot, freezing again is a no-op, and unfreezing reopens the pool', async () => {
      await http().get(`/research/${rid}/works`).set('Cookie', as(A)).expect(200);
      expect(works.poolWorks).toHaveBeenLastCalledWith(
        { ids: ['W1', 'W2'], filters: null },
        undefined,
        undefined,
      );
      works.poolIds.mockClear();
      await http().post(`/research/${rid}/freeze`).set('Cookie', as(A)).expect(201);
      expect(works.poolIds).not.toHaveBeenCalled();

      const res = await http().delete(`/research/${rid}/freeze`).set('Cookie', as(A)).expect(200);
      expect(res.body).toMatchObject({ frozenCount: null, frozenAt: null });
      await http().delete(`/research/${rid}/items/${workItemId}`).set('Cookie', as(A)).expect(200);
    });
  });

  describe('validation', () => {
    it.each([
      [{}],
      [{ name: '' }],
      [{ name: 'x'.repeat(201) }],
      [{ name: 'x', filters: { yearFrom: 1700 } }],
      // No implicit conversion (see CLAUDE.md), so a numeric string is not an int.
      [{ name: 'x', filters: { yearFrom: '2020' } }],
      [{ name: 'x', filters: { is_oa: 'true' } }],
      [{ name: 'x', filters: { yearFrom: 2020, yearTo: 2010 } }],
    ])('rejects create body %j', async (body) => {
      await http().post('/research').set('Cookie', as(A)).send(body).expect(400);
    });

    it.each([
      [{ kind: 'paper', refId: 'W1', label: 'P' }],
      [{ kind: 'work', refId: "W1' OR 1=1 --", label: 'P' }],
      [{ kind: 'work', refId: '', label: 'P' }],
      [{ kind: 'work', refId: 'W1' }],
    ])('rejects item body %j', async (body) => {
      await http().post(`/research/${rid}/items`).set('Cookie', as(A)).send(body).expect(400);
    });

    it('rejects a bad share email, ids that are not UUIDs, bad paging and unknown series', async () => {
      await http()
        .post(`/research/${rid}/shares`)
        .set('Cookie', as(A))
        .send({ email: 'not-an-email' })
        .expect(400);
      await http().get('/research/not-a-uuid').set('Cookie', as(A)).expect(400);
      await http().delete(`/research/${rid}/items/123`).set('Cookie', as(A)).expect(400);
      await http().get(`/research/${rid}/works?limit=0`).set('Cookie', as(A)).expect(400);
      await http().get(`/research/${rid}/works?limit=abc`).set('Cookie', as(A)).expect(400);
      await http().get(`/research/${rid}/stats/by-nothing`).set('Cookie', as(A)).expect(400);
    });

    it('turns paging into numbers and drops unknown fields', async () => {
      await http()
        .get(`/research/${rid}/works?limit=10&offset=20`)
        .set('Cookie', as(A))
        .expect(200);
      expect(works.poolWorks).toHaveBeenLastCalledWith(expect.anything(), 10, 20);
      await http()
        .patch(`/research/${rid}`)
        .set('Cookie', as(A))
        .send({ name: 'ok', userId: B.id })
        .expect(200);
      expect(researches.rows[0].userId).toBe(A.id);
    });
  });

  it('item notes, removal and delete work for the owner', async () => {
    const res = await http()
      .patch(`/research/${rid}/items/${workItemId}`)
      .set('Cookie', as(A))
      .send({ note: 'key paper' })
      .expect(200);
    expect(res.body).toMatchObject({ note: 'key paper' });
    await http().patch(`/research/${rid}/items/${randomUUID()}`).set('Cookie', as(A)).expect(404);
    await http().delete(`/research/${rid}`).set('Cookie', as(A)).expect(200);
    await http().get(`/research/${rid}`).set('Cookie', as(A)).expect(404);
  });

  it('exports CSV under a safe file name', async () => {
    await http()
      .patch(`/research/${rid}`)
      .set('Cookie', as(A))
      .send({ name: 'AI "ethics"/../x' })
      .expect(200);
    const res = await http().get(`/research/${rid}/export.csv`).set('Cookie', as(A)).expect(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toBe('attachment; filename="insyx-AI-ethicsx.csv"');
  });
});
