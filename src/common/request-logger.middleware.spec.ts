import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import { requestLogger } from './request-logger.middleware';

function mockReq(headers: Record<string, string> = {}) {
  return { headers, method: 'GET', originalUrl: '/v1/works' } as any;
}

function mockRes() {
  const res = new EventEmitter() as any;
  res.statusCode = 200;
  res.setHeader = jest.fn();
  return res;
}

describe('requestLogger', () => {
  it('mints a request ID, echoes it on the response, and always calls next', () => {
    const req = mockReq();
    const res = mockRes();
    const next = jest.fn();

    requestLogger(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(req.headers['x-request-id']).toEqual(expect.any(String));
    expect(res.setHeader).toHaveBeenCalledWith('x-request-id', req.headers['x-request-id']);
  });

  it('reuses an incoming x-request-id instead of minting a new one', () => {
    const req = mockReq({ 'x-request-id': 'incoming-id-123' });
    const res = mockRes();

    requestLogger(req, res, jest.fn());

    expect(req.headers['x-request-id']).toBe('incoming-id-123');
    expect(res.setHeader).toHaveBeenCalledWith('x-request-id', 'incoming-id-123');
  });

  it('logs the method, path, status, and request ID once the response finishes, not before', () => {
    const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const req = mockReq({ 'x-request-id': 'req-1' });
    const res = mockRes();
    res.statusCode = 404;

    requestLogger(req, res, jest.fn());
    expect(logSpy).not.toHaveBeenCalled();

    res.emit('finish');
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('req-1 GET /v1/works 404'));

    logSpy.mockRestore();
  });
});
