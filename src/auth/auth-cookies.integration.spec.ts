import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AuthController } from './auth.controller';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import { MailerService } from './mailer.service';
import { UsersService } from '../users/users.service';
import { REFRESH_COOKIE_PATH } from '../common/api-version';

const mockVerifyIdToken = jest.fn();
jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({ verifyIdToken: mockVerifyIdToken })),
}));

const googleTicket = (payload: object) => ({ getPayload: () => payload });

// Real AuthService and JWT signing; only the user store and Google are faked.
describe('AuthController cookies through the real AuthService', () => {
  let app: INestApplication<App>;
  const jwt = new JwtService({ secret: 'test-secret' });
  const user = {
    id: 'u1',
    email: 'g@example.test',
    name: 'G',
    affiliation: null,
    passwordHash: null,
    googleId: 'google-1',
    emailVerified: true,
    tokenVersion: 0,
  };
  const users = {
    findById: jest.fn(async (id: string) => (id === user.id ? user : null)),
    findByGoogleId: jest.fn(async (gid: string) => (gid === user.googleId ? user : null)),
    findByEmail: jest.fn(async () => null),
    incrementTokenVersion: jest.fn(async () => void user.tokenVersion++),
  };

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        AuthService,
        AuthGuard,
        { provide: JwtService, useValue: jwt },
        { provide: UsersService, useValue: users },
        { provide: MailerService, useValue: {} },
        { provide: ConfigService, useValue: new ConfigService({ GOOGLE_CLIENT_ID: 'cid' }) },
      ],
    }).compile();
    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();
  });

  afterAll(() => app.close());

  beforeEach(() => {
    user.tokenVersion = 0;
    mockVerifyIdToken.mockReset();
  });

  const http = () => request(app.getHttpServer());
  const setCookies = (res: request.Response) => [res.headers['set-cookie'] ?? []].flat();
  const cookie = (res: request.Response, name: string) =>
    setCookies(res).find((c) => c.startsWith(`${name}=`));
  const value = (c: string | undefined) => c?.split(';')[0].split('=')[1] ?? '';

  async function googleLogin() {
    mockVerifyIdToken.mockResolvedValue(
      googleTicket({ sub: 'google-1', email: user.email, email_verified: true }),
    );
    const res = await http().post('/auth/google').send({ idToken: 'id-token' }).expect(200);
    return {
      access: value(cookie(res, 'access_token')),
      refresh: value(cookie(res, 'refresh_token')),
      res,
    };
  }

  it('Google login sets both httpOnly cookies on their paths and returns only public fields', async () => {
    const { res } = await googleLogin();
    expect(mockVerifyIdToken).toHaveBeenCalledWith({ idToken: 'id-token', audience: 'cid' });
    expect(res.body).toEqual({ id: 'u1', email: user.email, name: 'G', affiliation: null });
    expect(cookie(res, 'access_token')).toMatch(/Path=\/;.*HttpOnly;.*SameSite=Lax/);
    expect(cookie(res, 'refresh_token')).toContain(`Path=${REFRESH_COOKIE_PATH};`);
    expect(cookie(res, 'refresh_token')).toContain('HttpOnly');
  });

  it.each([
    ['a token Google rejects', () => mockVerifyIdToken.mockRejectedValue(new Error('bad'))],
    [
      'an unverified Google email',
      () =>
        mockVerifyIdToken.mockResolvedValue(
          googleTicket({ sub: 'google-1', email: user.email, email_verified: false }),
        ),
    ],
  ])('Google login with %s is 401 and sets no cookie', async (_, arrange) => {
    arrange();
    const res = await http().post('/auth/google').send({ idToken: 'x' }).expect(401);
    expect(setCookies(res)).toEqual([]);
  });

  it('Google login without an idToken is 400', async () => {
    await http().post('/auth/google').send({}).expect(400);
    expect(mockVerifyIdToken).not.toHaveBeenCalled();
  });

  it('refresh swaps a valid refresh cookie for a new access cookie and keeps the refresh token', async () => {
    const { refresh } = await googleLogin();
    const res = await http()
      .post('/auth/refresh')
      .set('Cookie', `refresh_token=${refresh}`)
      .expect(200);
    const access = value(cookie(res, 'access_token'));
    await expect(jwt.verifyAsync(access)).resolves.toMatchObject({ sub: 'u1', type: 'access' });
    // No rotation: the refresh token lives until it expires or the token version changes.
    expect(cookie(res, 'refresh_token')).toBeUndefined();
  });

  it.each([
    ['no refresh cookie', () => Promise.resolve('')],
    ['a garbage token', () => Promise.resolve('refresh_token=garbage')],
    ['an access token in its place', async () => `refresh_token=${(await googleLogin()).access}`],
    [
      'a token signed with another secret',
      async () =>
        `refresh_token=${await new JwtService({ secret: 'other' }).signAsync({ sub: 'u1', type: 'refresh', v: 0 })}`,
    ],
    [
      'a token of a deleted user',
      async () => `refresh_token=${await jwt.signAsync({ sub: 'gone', type: 'refresh', v: 0 })}`,
    ],
  ])('refresh with %s is 401 and sets no cookie', async (_, makeCookie) => {
    const res = await http()
      .post('/auth/refresh')
      .set('Cookie', await makeCookie())
      .expect(401);
    expect(setCookies(res)).toEqual([]);
  });

  it('logout clears both cookies on the paths they were set on and revokes the refresh token', async () => {
    const { refresh } = await googleLogin();
    const res = await http()
      .post('/auth/logout')
      .set('Cookie', `refresh_token=${refresh}`)
      .expect(200);
    expect(cookie(res, 'access_token')).toMatch(
      /^access_token=;.*Path=\/;.*Expires=Thu, 01 Jan 1970/,
    );
    expect(cookie(res, 'refresh_token')).toMatch(
      new RegExp(`^refresh_token=;.*Path=${REFRESH_COOKIE_PATH};.*Expires=Thu, 01 Jan 1970`),
    );
    await http().post('/auth/refresh').set('Cookie', `refresh_token=${refresh}`).expect(401);
  });

  it('logout without cookies still succeeds and clears them', async () => {
    const res = await http().post('/auth/logout').expect(200);
    expect(res.body).toEqual({ success: true });
    expect(setCookies(res)).toHaveLength(2);
  });

  it('logout-all needs a session, then revokes every refresh token', async () => {
    await http().post('/auth/logout-all').expect(401);
    const { access, refresh } = await googleLogin();
    await http().post('/auth/logout-all').set('Cookie', `access_token=${access}`).expect(200);
    expect(users.incrementTokenVersion).toHaveBeenCalledWith('u1');
    await http().post('/auth/refresh').set('Cookie', `refresh_token=${refresh}`).expect(401);
  });
});
