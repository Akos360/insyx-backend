// The one global API prefix, set via app.setGlobalPrefix() in main.ts.
// Anything that needs to construct a full route path outside of Nest's own
// routing (cookie `path` scoping, mainly) imports this instead of
// hardcoding 'v1', so the two can never drift apart.
export const API_PREFIX = 'v1';

// The refresh-token cookie is scoped to this path (not '/') so it isn't sent
// on every request — a cookie's path is a literal string-prefix match
// against the request path, not route-aware, so both the controller that
// sets/clears it (auth.controller.ts) and the one that also clears it on
// account deletion (users.controller.ts) must use this exact same constant.
// Scoped to the whole /auth prefix, not just /auth/refresh: logout() reads
// this cookie to revoke it, and a cookie is only ever sent on a request
// whose path the cookie's own path prefixes — scoping it to /auth/refresh
// alone meant the browser correctly never sent it to /auth/logout at all.
export const REFRESH_COOKIE_PATH = `/${API_PREFIX}/auth`;
