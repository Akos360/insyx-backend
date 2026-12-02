import { ConfigService } from '@nestjs/config';
import { TrinoService, withTimeout } from './trino.service';

function fakeIter(rows: Record<string, unknown>[]) {
  return (async function* () {
    yield { columns: Object.keys(rows[0] ?? {}).map((name) => ({ name })), data: rows.map((r) => Object.values(r)) };
  })();
}

describe('TrinoService', () => {
  describe('query', () => {
    it('runs a second call only after the first one finishes, even if both are fired without awaiting', async () => {
      const service = new TrinoService(new ConfigService());
      const order: string[] = [];
      const client = {
        query: jest.fn((sql: string) =>
          new Promise((resolve) => {
            order.push(`start:${sql}`);
            setTimeout(() => {
              order.push(`end:${sql}`);
              resolve(fakeIter([{ sql }]));
            }, 10);
          }),
        ),
      };
      (service as unknown as { client: typeof client }).client = client;

      const first = service.query('A');
      const second = service.query('B');
      await Promise.all([first, second]);

      expect(order).toEqual(['start:A', 'end:A', 'start:B', 'end:B']);
    });

    it('throws when Trino reports a query error instead of returning empty rows', async () => {
      const service = new TrinoService(new ConfigService());
      const client = {
        query: jest.fn().mockResolvedValue(
          (async function* () {
            yield { error: { errorName: 'EXCEEDED_TIME_LIMIT', message: 'Query exceeded maximum time limit of 60s' } };
          })(),
        ),
      };
      (service as unknown as { client: typeof client }).client = client;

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

    it('returns ok:false instead of throwing when the underlying query fails', async () => {
      const service = new TrinoService(new ConfigService());
      jest.spyOn(service, 'query').mockRejectedValue(new Error('connection refused'));

      await expect(service.health()).resolves.toEqual({
        ok: false,
        error: 'connection refused',
      });
    });
  });
});
