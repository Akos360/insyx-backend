import type { Request, Response, NextFunction } from 'express';

// Redirects to https only when x-forwarded-proto: http shows a TLS proxy upstream.
// Not gated on NODE_ENV: Docker sets production locally too, with no proxy.
export function forceHttps(req: Request, res: Response, next: NextFunction): void {
  const forwardedProto = req.headers['x-forwarded-proto'];
  if (forwardedProto === 'http') {
    res.redirect(301, `https://${req.headers.host}${req.originalUrl}`);
    return;
  }
  next();
}
