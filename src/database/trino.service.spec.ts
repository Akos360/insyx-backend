import { ConfigService } from '@nestjs/config';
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
