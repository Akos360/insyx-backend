export type AccessTokenPayload = { sub: string; email: string; type: 'access' };
// v: the token-version this refresh token was issued under — see
// AuthService's tokenVersions map for why (revocation on logout/password change).
export type RefreshTokenPayload = { sub: string; type: 'refresh'; v: number };

// Response shape for all auth endpoints — never includes passwordHash or other sensitive fields.
export type AuthUserResponse = { id: string; email: string; name: string | null; affiliation: string | null };
