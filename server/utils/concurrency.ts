/**
 * Run an async job over every entry with a bounded number in flight. Album
 * moves and renames touch three storage objects per item, so a selection of a
 * few hundred is thousands of round trips — sequentially that is minutes, and
 * unbounded `Promise.all` opens thousands of sockets at once.
 */
export async function mapWithConcurrency<T, R>(
  values: T[],
  limit: number,
  run: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (cursor < values.length) {
      const index = cursor++;
      results[index] = await run(values[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Hands out a fixed number of slots, first come first served. */
export class Semaphore {
  private readonly waiting: Array<() => void> = [];

  constructor(private free: number) {}

  /** Wait for a slot. Call the returned function once to give it back. */
  async acquire(): Promise<() => void> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    return () => {
      const next = this.waiting.shift();
      // A slot given back goes straight to whoever has waited longest.
      if (next) next();
      else this.free++;
    };
  }
}
