import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Trino } from 'trino-client';
import { TrinoService, withTimeout } from './trino.service';

function fakeIter(rows: Record<string, unknown>[]) {
  return (async function* () {
    yield {
      columns: Object.keys(rows[0] ?? {}).map((name) => ({ name })),
      data: rows.map((r) => Object.values(r)),
    };
  })();
}

// Installs fake clients the way onModuleInit would create real ones.
function useClients(service: TrinoService, clients: unknown[]) {
  Object.assign(service as object, {
    clients,
    queues: clients.map(() => Promise.resolve()),
    pending: clients.map(() => 0),
  });
}

describe('TrinoService', () => {
  describe('query', () => {
    it('runs a second call only after the first one finishes, even if both are fired without awaiting', async () => {
      const service = new TrinoService(new ConfigService());
      const order: string[] = [];
      const client = {
        query: jest.fn(
          (sql: string) =>
            new Promise((resolve) => {
              order.push(`start:${sql}`);
              setTimeout(() => {
                order.push(`end:${sql}`);
                resolve(fakeIter([{ sql }]));
              }, 10);
            }),
        ),
      };
      useClients(service, [client]);

      const first = service.query('A');
      const second = service.query('B');
      await Promise.all([first, second]);

      expect(order).toEqual(['start:A', 'end:A', 'start:B', 'end:B']);
    });

    it('runs queries in parallel on separate clients, and still one at a time per client', async () => {
      const service = new TrinoService(new ConfigService());
      const order: string[] = [];
      const makeClient = (name: string) => ({
        query: jest.fn(
          (sql: string) =>
            new Promise((resolve) => {
              order.push(`start:${name}:${sql}`);
              setTimeout(() => {
                order.push(`end:${name}:${sql}`);
                resolve(fakeIter([{ sql }]));
              }, 10);
            }),
        ),
      });
      useClients(service, [makeClient('c1'), makeClient('c2')]);

      const results = await Promise.all([
        service.query('A'),
        service.query('B'),
        service.query('C'),
      ]);

      expect(results.map((r) => r[0].sql)).toEqual(['A', 'B', 'C']);
      // A and B start together on different clients; C waits for c1 to finish A.
      expect(order.slice(0, 2)).toEqual(['start:c1:A', 'start:c2:B']);
      expect(order.indexOf('start:c1:C')).toBeGreaterThan(order.indexOf('end:c1:A'));
    });

    it('throws when Trino reports a query error instead of returning empty rows', async () => {
      const service = new TrinoService(new ConfigService());
      const client = {
        query: jest.fn().mockResolvedValue(
          (async function* () {
            yield {
              error: {
                errorName: 'EXCEEDED_TIME_LIMIT',
                message: 'Query exceeded maximum time limit of 60s',
              },
            };
          })(),
        ),
      };
      useClients(service, [client]);

      await expect(service.query('SELECT 1')).rejects.toThrow('EXCEEDED_TIME_LIMIT');
    });
  });

  describe('onModuleInit', () => {
    beforeEach(() => jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined));
    afterEach(() => jest.restoreAllMocks());

    function init(env: Record<string, string>) {
      const create = jest.spyOn(Trino, 'create').mockReturnValue({} as Trino);
      new TrinoService(new ConfigService(env)).onModuleInit();
      return create;
    }

    it('defaults to two clients on the local lakehouse with a server-side time limit', () => {
      const create = init({});
      expect(create).toHaveBeenCalledTimes(2);
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          server: 'http://127.0.0.1:8080',
          catalog: 'iceberg',
          schema: 'scisci',
          session: { query_max_execution_time: '60s' },
        }),
      );
    });

    it.each([
      ['4', 4],
      ['0', 1],
      ['abc', 1],
    ])('TRINO_CONCURRENCY=%s gives %i client(s)', (value, clients) => {
      expect(init({ TRINO_CONCURRENCY: value, TRINO_HOST: 'http://t:1' })).toHaveBeenCalledTimes(
        clients,
      );
    });
  });

  describe('client-side timeout', () => {
    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it('fails a query Trino never answers and lets the next one on that client run', async () => {
      jest.useFakeTimers();
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const service = new TrinoService(new ConfigService());
      const client = {
        query: jest
          .fn()
          .mockReturnValueOnce(new Promise(() => undefined))
          .mockResolvedValueOnce(fakeIter([{ ok: 1 }])),
      };
      useClients(service, [client]);

      const stuck = service.query('STUCK');
      const next = service.query('NEXT');
      const stuckDone = expect(stuck).rejects.toThrow('timed out after 70000 ms');
      await jest.advanceTimersByTimeAsync(70_000);
      await stuckDone;
      await expect(next).resolves.toEqual([{ ok: 1 }]);
    });

    it('keeps the queue going after a failed query and logs the SQL', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const service = new TrinoService(new ConfigService());
      const client = {
        query: jest
          .fn()
          .mockRejectedValueOnce(new Error('connection reset'))
          .mockResolvedValueOnce(fakeIter([{ ok: 1 }])),
      };
      useClients(service, [client]);

      await expect(service.query('FIRST')).rejects.toThrow('connection reset');
      await expect(service.query('SECOND')).resolves.toEqual([{ ok: 1 }]);
      expect(error).toHaveBeenCalledWith('Query failed: FIRST', expect.any(Error));
    });
  });

  describe('withTimeout', () => {
    it('rejects when the promise never settles, so the queue can move on', async () => {
      await expect(withTimeout(new Promise(() => undefined), 20)).rejects.toThrow('timed out');
    });

    it('passes the value through when the promise is fast enough', async () => {
      await expect(withTimeout(Promise.resolve(42), 1000)).resolves.toBe(42);
    });
  });

  describe('health', () => {
    it('returns ok:true with the query rows on success', async () => {
      const service = new TrinoService(new ConfigService());
      jest.spyOn(service, 'query').mockResolvedValue([{ catalog: 'iceberg', schema: 'scisci' }]);

      await expect(service.health()).resolves.toEqual({
        ok: true,
        rows: [{ catalog: 'iceberg', schema: 'scisci' }],
      });
    });

    it('returns ok:false with a generic message instead of throwing when the query fails', async () => {
      const service = new TrinoService(new ConfigService());
      jest.spyOn(service, 'query').mockRejectedValue(new Error('connection refused'));

      await expect(service.health()).resolves.toEqual({
        ok: false,
        error: 'Trino unavailable',
      });
    });
  });
});
