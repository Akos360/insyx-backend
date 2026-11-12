import type { Request, Response, NextFunction } from 'express';
import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

const logger = new Logger('HTTP');

/**
 * One structured log line per request, with a correlation ID — the only
 * logging in this app before this was Logger.error inside TrinoService on
 * query failure, with no way to trace a request through anything else it
 * touched. Honors an incoming x-request-id (e.g. from a reverse proxy)
 * instead of always minting a new one, and echoes it back on the response
 * so a client/proxy can correlate its own logs to this one.
 */
export function requestLogger(req: Request, res: Response, next: NextFunction): void {
  const requestId = (req.headers['x-request-id'] as string | undefined) ?? randomUUID();
  req.headers['x-request-id'] = requestId;
  res.setHeader('x-request-id', requestId);

  const startedAt = Date.now();
  res.on('finish', () => {
    const durationMs = Date.now() - startedAt;
    logger.log(`${requestId} ${req.method} ${req.originalUrl} ${res.statusCode} ${durationMs}ms`);
  });

  next();
}
