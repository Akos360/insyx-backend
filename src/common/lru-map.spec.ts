import { LruMap } from './lru-map';

describe('LruMap', () => {
  it('never holds more than max entries', () => {
    const m = new LruMap<string, number>(3);
    for (let i = 0; i < 100; i++) m.set(`k${i}`, i);
    expect(m.size).toBe(3);
    expect([...m.keys()]).toEqual(['k97', 'k98', 'k99']);
  });

  it('evicts the least recently used entry, not the oldest inserted', () => {
    const m = new LruMap<string, number>(2);
    m.set('a', 1);
    m.set('b', 2);
    m.get('a'); // a is now newer than b
    m.set('c', 3);
    expect(m.has('a')).toBe(true);
    expect(m.has('b')).toBe(false);
  });

  it('returns undefined for a missing key without inserting it', () => {
    const m = new LruMap<string, number>(2);
    expect(m.get('x')).toBeUndefined();
    expect(m.size).toBe(0);
  });
});
