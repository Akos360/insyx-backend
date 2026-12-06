import { RefreshingCache } from './refreshing-cache';

describe('RefreshingCache', () => {
  function setup() {
    let clock = 0;
    let calls = 0;
    let fail = false;
    const resolvers: ((v: number) => void)[] = [];
    const load = jest.fn(() => {
      calls++;
      if (fail) return Promise.reject(new Error('down'));
      return new Promise<number>((resolve) => resolvers.push(resolve));
    });
    const errors: unknown[] = [];
    const cache = new RefreshingCache(
      load,
      100,
      (e) => errors.push(e),
      () => clock,
    );
    return {
      cache,
      load,
      errors,
      resolvers,
      tick: (ms: number) => (clock += ms),
      setFail: (v: boolean) => (fail = v),
      calls: () => calls,
    };
  }

  it('shares one in-flight load between concurrent first callers', async () => {
    const t = setup();
    const a = t.cache.get();
    const b = t.cache.get();
    t.resolvers[0](1);
    await expect(Promise.all([a, b])).resolves.toEqual([1, 1]);
    expect(t.calls()).toBe(1);
  });

  it('serves the stale value while refreshing in the background after the TTL', async () => {
    const t = setup();
    const first = t.cache.get();
    t.resolvers[0](1);
    await first;
    t.tick(150);
    await expect(t.cache.get()).resolves.toBe(1); // stale, no wait
    await expect(t.cache.get()).resolves.toBe(1); // still one refresh in flight
    expect(t.calls()).toBe(2);
    t.resolvers[1](2);
    await Promise.resolve();
    await Promise.resolve();
    await expect(t.cache.get()).resolves.toBe(2);
  });

  it('keeps the old value when a background refresh fails', async () => {
    const t = setup();
    const first = t.cache.get();
    t.resolvers[0](1);
    await first;
    t.tick(150);
    t.setFail(true);
    await expect(t.cache.get()).resolves.toBe(1);
    await new Promise((r) => setImmediate(r));
    expect(t.errors).toHaveLength(1);
    await expect(t.cache.get()).resolves.toBe(1);
  });

  it('retries after a failed initial load instead of caching the failure', async () => {
    const t = setup();
    t.setFail(true);
    await expect(t.cache.get()).rejects.toThrow('down');
    t.setFail(false);
    const again = t.cache.get();
    t.resolvers[0](7);
    await expect(again).resolves.toBe(7);
  });
});
