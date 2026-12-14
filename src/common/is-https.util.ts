import type { Request } from 'express';

// Needs proof of https, never NODE_ENV (Docker always sets production). Drives the cookies' `secure` flag.
export function isHttps(req: Request): boolean {
  return req.secure || req.headers['x-forwarded-proto'] === 'https';
}
