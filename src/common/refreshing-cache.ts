/**
 * Holds one expensively computed value (e.g. a corpus-wide aggregate) and
 * refreshes it in the background once it is older than `ttlMs`, serving the
 * previous value meanwhile. Concurrent callers share one in-flight load, so an
 * expired cache never triggers the same heavy query several times at once.
 * The very first call (or the first after a failed initial load) waits.
 */
export class RefreshingCache<T> {
  private value: T | undefined;
  private loadedAt = 0;
  private inFlight: Promise<T> | null = null;

  constructor(
    private readonly load: () => Promise<T>,
    private readonly ttlMs: number,
    private readonly onBackgroundError: (error: unknown) => void = () => undefined,
    private readonly now: () => number = Date.now,
  ) {}

  async get(): Promise<T> {
    if (this.value === undefined) return this.refresh();
    if (this.now() - this.loadedAt > this.ttlMs) this.refresh().catch(this.onBackgroundError);
    return this.value;
  }

  refresh(): Promise<T> {
    this.inFlight ??= this.load()
      .then((value) => {
        this.value = value;
        this.loadedAt = this.now();
        return value;
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }
}
