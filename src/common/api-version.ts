// Global API prefix; code building full paths outside Nest routing imports it so they can't drift.
export const API_PREFIX = 'v1';

// Refresh-cookie path. Cookie paths are literal prefixes, so setting and clearing must use the same value.
// Whole /auth, not /auth/refresh: logout() must receive the cookie to revoke it.
export const REFRESH_COOKIE_PATH = `/${API_PREFIX}/auth`;
