/**
 * A Map that keeps at most `max` entries, dropping the least recently used.
 * Used as the response-cache store: cache-manager v7 ignores CacheModule's own
 * `max` option unless a store is passed in, so without this the cache grew
 * with every distinct URL (each globe pan, each search) until out of memory.
 */
export class LruMap<K, V> extends Map<K, V> {
  constructor(private readonly max: number) {
    super();
  }

  override get(key: K): V | undefined {
    if (!super.has(key)) return undefined;
    const value = super.get(key) as V;
    // Re-insert so it becomes the newest; Map iterates in insertion order.
    super.delete(key);
    super.set(key, value);
    return value;
  }

  override set(key: K, value: V): this {
    super.delete(key);
    super.set(key, value);
    while (this.size > this.max) {
      super.delete(this.keys().next().value as K);
    }
    return this;
  }
}
