export type AccessTokenPayload = { sub: string; email: string; type: 'access' };
// v: users.tokenVersion when this refresh token was issued; raising it revokes the token
// (logout, password change, "log out everywhere").
export type RefreshTokenPayload = { sub: string; type: 'refresh'; v: number };

// Response shape for all auth endpoints — never includes passwordHash or other sensitive fields.
export type AuthUserResponse = {
  id: string;
  email: string;
  name: string | null;
  affiliation: string | null;
};
