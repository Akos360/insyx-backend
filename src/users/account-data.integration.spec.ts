import { randomUUID } from 'crypto';
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FindOperator } from 'typeorm';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AuthController } from '../auth/auth.controller';
import { AuthGuard } from '../auth/auth.guard';
import { AuthService } from '../auth/auth.service';
import { MailerService } from '../auth/mailer.service';
import { Research } from '../research/research.entity';
import { AccountRetentionService, UNVERIFIED_RETENTION_MS } from './account-retention.service';
import { User } from './user.entity';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

const mockVerifyIdToken = jest.fn();
jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({ verifyIdToken: mockVerifyIdToken })),
}));

type Row = Record<string, unknown>;

// The FindOperators the users table is queried with (equality, IsNull, LessThan).
function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (!(v instanceof FindOperator)) return row[k] === v;
    if (v.type === 'isNull') return row[k] === null || row[k] === undefined;
    if (v.type === 'lessThan') return (row[k] as Date) < (v.value as Date);
    throw new Error(`unsupported operator ${v.type}`);
  });
}

// Just the TypeORM calls UsersService makes, so the real services run end to end.
const userRows: Row[] = [];
const userRepo = {
  findOneBy: async (where: Row) => userRows.find((r) => matches(r, where)) ?? null,
  create: (r: Row) => ({ ...r }),
  save: async (r: Row) => {
    const now = new Date();
    const saved = {
      id: randomUUID(),
      emailVerified: false,
      googleId: null,
      tokenVersion: 0,
      createdAt: now,
      updatedAt: now,
      ...r,
    };
    userRows.push(saved);
    return saved;
  },
  update: async (where: Row, patch: Row) =>
    userRows.filter((r) => matches(r, where)).forEach((r) => Object.assign(r, patch)),
  increment: async () => undefined,
  delete: async (where: Row) => {
    const gone = userRows.filter((r) => matches(r, where));
    gone.forEach((r) => userRows.splice(userRows.indexOf(r), 1));
    return { affected: gone.length };
  },
};
// Rows already carry their items and shares (the relations exportData asks for).
const researchRows: Row[] = [];
const researchRepo = {
  find: async (o: { where: Row }) => researchRows.filter((r) => matches(r, o.where)),
};

describe('Terms, data export and retention through the real controllers and services', () => {
  let app: INestApplication<App>;
  const jwt = new JwtService({ secret: 'test-secret' });
  const mailer = { sendVerificationEmail: jest.fn() };
  const http = () => request(app.getHttpServer());
  const sessionOf = async (u: Row) =>
    `access_token=${await jwt.signAsync({ sub: u.id, email: u.email, type: 'access' })}`;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      controllers: [AuthController, UsersController],
      providers: [
        AuthService,
        UsersService,
        AccountRetentionService,
        AuthGuard,
        { provide: JwtService, useValue: jwt },
        { provide: MailerService, useValue: mailer },
        { provide: ConfigService, useValue: new ConfigService({ GOOGLE_CLIENT_ID: 'cid' }) },
        { provide: getRepositoryToken(User), useValue: userRepo },
        { provide: getRepositoryToken(Research), useValue: researchRepo },
      ],
    }).compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    // Same pipe options as main.ts.
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();
  });

  afterAll(() => app.close());

  beforeEach(() => {
    userRows.length = 0;
    researchRows.length = 0;
    mockVerifyIdToken.mockReset();
  });

  describe('POST /auth/register', () => {
    const body = { email: 'new@example.test', password: 'a-long-enough-password' };

    it.each([[{}], [{ acceptTerms: false }], [{ acceptTerms: 'true' }], [{ acceptTerms: 1 }]])(
      'is 400 and creates nothing with %j',
      async (extra) => {
        await http()
          .post('/auth/register')
          .send({ ...body, ...extra })
          .expect(400);
        expect(userRows).toHaveLength(0);
      },
    );

    it('stores termsAcceptedAt when acceptTerms is true', async () => {
      const before = Date.now();
      await http()
        .post('/auth/register')
        .send({ ...body, acceptTerms: true })
        .expect(201);
      expect(userRows).toHaveLength(1);
      expect((userRows[0].termsAcceptedAt as Date).getTime()).toBeGreaterThanOrEqual(before);
    });
  });

  describe('POST /auth/google', () => {
    const googleSays = (sub: string, email: string) =>
      mockVerifyIdToken.mockResolvedValue({
        getPayload: () => ({ sub, email, email_verified: true }),
      });

    it.each([[{}], [{ acceptTerms: false }]])(
      'refuses to create a new user with %j: 400 TERMS_REQUIRED, no session',
      async (extra) => {
        googleSays('g-new', 'new@example.test');
        const res = await http()
          .post('/auth/google')
          .send({ idToken: 'x', ...extra })
          .expect(400);
        expect(res.body).toMatchObject({ code: 'TERMS_REQUIRED' });
        expect(res.headers['set-cookie']).toBeUndefined();
        expect(userRows).toHaveLength(0);
      },
    );

    it('creates a new user with acceptTerms true and records the time', async () => {
      googleSays('g-new', 'new@example.test');
      await http().post('/auth/google').send({ idToken: 'x', acceptTerms: true }).expect(200);
      expect(userRows).toEqual([
        expect.objectContaining({ googleId: 'g-new', termsAcceptedAt: expect.any(Date) }),
      ]);
    });

    it('logs an existing user in without acceptTerms, and leaves a null termsAcceptedAt alone', async () => {
      await userRepo.save({ email: 'old@example.test', googleId: 'g-old', termsAcceptedAt: null });
      googleSays('g-old', 'old@example.test');
      await http().post('/auth/google').send({ idToken: 'x' }).expect(200);
      expect(userRows).toHaveLength(1);
      expect(userRows[0].termsAcceptedAt).toBeNull();
    });
  });

  describe('GET /users/me/export', () => {
    let owner: Row;
    beforeEach(async () => {
      owner = await userRepo.save({
        email: 'owner@example.test',
        name: 'Owner',
        passwordHash: 'bcrypt-hash-secret',
        googleId: 'google-sub-secret',
        resetTokenHash: 'reset-hash-secret',
        verifyTokenHash: 'verify-hash-secret',
        tokenVersion: 7,
        emailVerified: true,
        termsAcceptedAt: new Date('2026-12-01T00:00:00Z'),
      });
      const other = await userRepo.save({ email: 'other@example.test', passwordHash: 'x' });
      researchRows.push(
        {
          id: randomUUID(),
          userId: owner.id,
          name: 'AI ethics',
          notes: 'my notes',
          filters: { field: 'AI' },
          frozenAt: new Date(),
          frozenIds: ['W1'],
          items: [{ id: 'i1', kind: 'work', refId: 'W1', label: 'Paper', note: 'key paper' }],
          shares: [{ userId: other.id, user: other }],
        },
        { id: randomUUID(), userId: other.id, name: 'Not yours', items: [], shares: [] },
      );
    });

    it('needs a session', async () => {
      await http().get('/users/me/export').expect(401);
    });

    it('downloads the account and owned researches as a JSON attachment, without secrets', async () => {
      const res = await http()
        .get('/users/me/export')
        .set('Cookie', await sessionOf(owner))
        .expect(200);
      expect(res.headers['content-type']).toContain('application/json');
      expect(res.headers['content-disposition']).toBe('attachment; filename="insyx-data.json"');
      const data = res.body as {
        account: Row;
        researches: (Row & { items: Row[]; sharedWith: string[] })[];
      };
      expect(data.account).toMatchObject({
        id: owner.id,
        email: 'owner@example.test',
        name: 'Owner',
        emailVerified: true,
        googleLinked: true,
        termsAcceptedAt: '2026-12-01T00:00:00.000Z',
      });
      expect(data.researches).toHaveLength(1);
      expect(data.researches[0]).toMatchObject({
        name: 'AI ethics',
        notes: 'my notes',
        filters: { field: 'AI' },
        frozenIds: ['W1'],
        items: [{ kind: 'work', refId: 'W1', label: 'Paper', note: 'key paper' }],
        sharedWith: ['other@example.test'],
      });

      const text = JSON.stringify(res.body);
      for (const secret of ['bcrypt-hash-secret', 'google-sub-secret', 'reset-hash-secret']) {
        expect(text).not.toContain(secret);
      }
      expect(text).not.toContain('verify-hash-secret');
      expect(text).not.toMatch(/passwordHash|tokenVersion|TokenHash|"googleId"/);
      expect(text).not.toContain('Not yours');
    });
  });

  describe('retention', () => {
    it('deletes only unverified password accounts older than 30 days', async () => {
      const old = new Date(Date.now() - UNVERIFIED_RETENTION_MS - 60_000);
      const stale = { emailVerified: false, createdAt: old, updatedAt: old };
      await userRepo.save({ email: 'stale@example.test', passwordHash: 'h', ...stale });
      await userRepo.save({ email: 'fresh@example.test', passwordHash: 'h', emailVerified: false });
      await userRepo.save({ email: 'verified@example.test', ...stale, emailVerified: true });
      await userRepo.save({ email: 'google@example.test', ...stale, googleId: 'g' });
      // Changed its email recently: the clock restarts from that change.
      await userRepo.save({ email: 'changed@example.test', ...stale, updatedAt: new Date() });

      await app.get(AccountRetentionService).purge();

      expect(userRows.map((r) => r.email).sort()).toEqual([
        'changed@example.test',
        'fresh@example.test',
        'google@example.test',
        'verified@example.test',
      ]);
    });
  });
});
