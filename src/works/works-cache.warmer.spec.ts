import type { Cache } from 'cache-manager';
import { WorksCacheWarmer } from './works-cache.warmer';
import type { WorksService } from './works.service';

describe('WorksCacheWarmer', () => {
  function setup(failing?: keyof WorksService) {
    const works = new Proxy(
      {},
      {
        get: (_t, name) =>
          name === failing
            ? () => Promise.reject(new Error('trino down'))
            : () => Promise.resolve([String(name)]),
      },
    ) as unknown as WorksService;
    const set = jest.fn().mockResolvedValue(undefined);
    const warmer = new WorksCacheWarmer(works, { set } as unknown as Cache);
    return { warmer, set };
  }

  it('stores each default response under the URL the interceptor caches by', async () => {
    const { warmer, set } = setup();
    await warmer.warm();
    expect(set).toHaveBeenCalledWith(
      '/v1/works/stats/by-year',
      ['statsByYear'],
      expect.any(Number),
    );
    expect(set).toHaveBeenCalledWith(
      '/v1/works/stats/scatter?limit=500',
      ['scatterSample'],
      expect.any(Number),
    );
    expect(set).toHaveBeenCalledWith('/v1/works/fields', ['fields'], expect.any(Number));
  });

  it('keeps warming the rest when one query fails', async () => {
    const { warmer, set } = setup('statsByYear');
    await warmer.warm();
    expect(set).not.toHaveBeenCalledWith(
      '/v1/works/stats/by-year',
      expect.anything(),
      expect.anything(),
    );
    expect(set).toHaveBeenCalledWith(
      '/v1/works/stats/by-type',
      ['statsByType'],
      expect.any(Number),
    );
  });
});
