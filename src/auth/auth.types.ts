export type AccessTokenPayload = { sub: string; email: string; type: 'access' };
// v: users.tokenVersion at issue time; raising it revokes the token.
export type RefreshTokenPayload = { sub: string; type: 'refresh'; v: number };

// Never includes passwordHash or other sensitive fields.
export type AuthUserResponse = {
  id: string;
  email: string;
  name: string | null;
  affiliation: string | null;
};
