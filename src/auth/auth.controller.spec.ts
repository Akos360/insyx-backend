import { UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { REFRESH_COOKIE_PATH } from '../common/api-version';

describe('AuthController', () => {
  const user = { id: 'u1', email: 'a@b.com', name: 'Jane', affiliation: null };
  let auth: Record<string, jest.Mock>;
  let controller: AuthController;
  let res: { cookie: jest.Mock; clearCookie: jest.Mock };
  const req = (cookies: Record<string, string> = {}) =>
    ({ cookies, secure: false, headers: {} }) as unknown as Request;

  beforeEach(() => {
    auth = {
      register: jest.fn().mockResolvedValue(user),
      validateCredentials: jest.fn().mockResolvedValue(user),
      issueTokens: jest.fn().mockResolvedValue({ accessToken: 'acc', refreshToken: 'ref' }),
      revokeByRefreshToken: jest.fn(),
      refreshAccessToken: jest.fn().mockResolvedValue('acc2'),
      me: jest.fn().mockResolvedValue(user),
      verifyEmail: jest.fn().mockResolvedValue(user),
      resetPassword: jest.fn().mockResolvedValue({ ...user, passwordHash: 'h' }),
      resendVerification: jest.fn(),
      requestPasswordReset: jest.fn(),
      updateProfile: jest.fn().mockResolvedValue(user),
      revokeRefreshTokens: jest.fn(),
    };
    controller = new AuthController(auth as unknown as AuthService);
    res = { cookie: jest.fn(), clearCookie: jest.fn() };
  });

  it('register passes email, password and name, and starts no session', async () => {
    const body = await controller.register({
      email: 'a@b.com',
      password: 'pw',
      name: 'Jane',
      acceptTerms: true,
    });
    expect(auth.register).toHaveBeenCalledWith('a@b.com', 'pw', 'Jane');
    expect(body).toEqual({ verificationRequired: true, email: 'a@b.com' });
    expect(auth.issueTokens).not.toHaveBeenCalled();
  });

  it('login sets both httpOnly cookies and returns the user', async () => {
    const body = await controller.login(
      { email: 'a@b.com', password: 'pw' },
      req(),
      res as unknown as Response,
    );
    expect(body).toEqual(user);
    expect(res.cookie).toHaveBeenCalledWith(
      'access_token',
      'acc',
      expect.objectContaining({ httpOnly: true, path: '/' }),
    );
    expect(res.cookie).toHaveBeenCalledWith(
      'refresh_token',
      'ref',
      expect.objectContaining({ httpOnly: true, path: REFRESH_COOKIE_PATH }),
    );
  });

  it('logout revokes the refresh token and clears both cookies', async () => {
    await controller.logout(req({ refresh_token: 'ref' }), res as unknown as Response);
    expect(auth.revokeByRefreshToken).toHaveBeenCalledWith('ref');
    expect(res.clearCookie).toHaveBeenCalledWith('access_token', { path: '/' });
    expect(res.clearCookie).toHaveBeenCalledWith('refresh_token', { path: REFRESH_COOKIE_PATH });
  });

  it('refresh sets a new access cookie', async () => {
    await controller.refresh(req({ refresh_token: 'ref' }), res as unknown as Response);
    expect(auth.refreshAccessToken).toHaveBeenCalledWith('ref');
    expect(res.cookie).toHaveBeenCalledWith('access_token', 'acc2', expect.any(Object));
  });

  it('refresh without a cookie is 401', async () => {
    await expect(controller.refresh(req(), res as unknown as Response)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(res.cookie).not.toHaveBeenCalled();
  });

  it('me looks up the session user', async () => {
    const r = Object.assign(req(), { user: { sub: 'u1' } });
    expect(await controller.me(r as never)).toEqual(user);
    expect(auth.me).toHaveBeenCalledWith('u1');
  });

  it.each([
    [
      'verifyEmail',
      () => controller.verifyEmail({ token: 't' }, req(), res as unknown as Response),
    ],
    [
      'resetPassword',
      () =>
        controller.resetPassword(
          { token: 't', newPassword: 'pw' },
          req(),
          res as unknown as Response,
        ),
    ],
  ])('%s starts a session and returns only public fields', async (_, call) => {
    expect(await call()).toEqual(user);
    expect(res.cookie).toHaveBeenCalledWith('access_token', 'acc', expect.any(Object));
    expect(res.cookie).toHaveBeenCalledWith(
      'refresh_token',
      'ref',
      expect.objectContaining({ path: REFRESH_COOKIE_PATH }),
    );
  });

  it('resend-verification and forgot-password answer the same whatever the email', async () => {
    const a = await controller.resendVerification({ email: 'x@y.z' });
    const b = await controller.forgotPassword({ email: 'x@y.z' });
    expect(auth.resendVerification).toHaveBeenCalledWith('x@y.z');
    expect(auth.requestPasswordReset).toHaveBeenCalledWith('x@y.z');
    expect(a.message).toMatch(/^If that account/);
    expect(b.message).toMatch(/^If that email/);
  });

  it('updateMe updates the session user', async () => {
    const r = Object.assign(req(), { user: { sub: 'u1' } });
    await controller.updateMe(r as never, { name: 'New' });
    expect(auth.updateProfile).toHaveBeenCalledWith('u1', { name: 'New' });
  });
});
