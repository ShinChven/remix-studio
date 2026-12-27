import type { Readable } from 'node:stream';

/** A read that waits this long for its next bytes has stalled. */
const IDLE_TIMEOUT_MS = 20_000;

/** Pauses before each new connection; a read that breaks once more after these fails. */
const RETRY_DELAYS_MS = [500, 1_000, 2_000];

export interface ReadStreamSource {
  readStream(key: string, opts?: { start?: number; signal?: AbortSignal }): Promise<Readable>;
}

export interface ResumableReadOptions {
  /** Aborting it ends the read at once with the signal's reason. */
  signal?: AbortSignal;
  idleTimeoutMs?: number;
  retryDelaysMs?: number[];
}

function httpStatus(err: unknown): number | undefined {
  return (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
}

/** Whether storage gave an answer that asking again will not change, such as a missing file. */
function isFinalAnswer(err: unknown): boolean {
  const status = httpStatus(err);
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * Reads a stored file, picking up where it left off on a new connection when
 * one breaks or goes quiet. Only time spent waiting for storage counts as
 * quiet: a reader that is slow to take the data can take as long as it needs.
 *
 * The file must not change while it is read. Stored media never does: a new
 * version gets a new key.
 */
export async function* readResumable(
  storage: ReadStreamSource,
  key: string,
  { signal, idleTimeoutMs = IDLE_TIMEOUT_MS, retryDelaysMs = RETRY_DELAYS_MS }: ResumableReadOptions = {},
): AsyncGenerator<Buffer, void, undefined> {
  let received = 0;
  let lastError: unknown;

  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const connection = new AbortController();
    let stream: Readable | undefined;
    // Ends whatever the read is waiting on, before or after the file opened.
    const breakOff = (err: Error) => {
      connection.abort(err);
      stream?.destroy(err);
    };
    const onAbort = () => breakOff(signal!.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    const untilIdle = async <T>(work: Promise<T>, doing: string): Promise<T> => {
      const timer = setTimeout(() => breakOff(new Error(`Idle timeout ${doing} the file`)), idleTimeoutMs);
      try {
        return await work;
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      stream = await untilIdle(openStream(storage, key, received, connection.signal), 'opening');
      connection.signal.throwIfAborted();
      const chunks = stream[Symbol.asyncIterator]();
      for (;;) {
        const next = await untilIdle(chunks.next(), 'reading');
        if (next.done) return;
        received += next.value.length;
        yield next.value;
      }
    } catch (err) {
      signal?.throwIfAborted();
      // Everything had arrived, so what broke the read was the content itself
      // (a failed checksum, say): report that, not the empty range.
      if (httpStatus(err) === 416 && lastError) throw lastError;
      if (isFinalAnswer(err) || attempt >= retryDelaysMs.length) throw err;
      lastError = err;
      console.warn(`[Storage] Reading ${key} broke off at byte ${received} (${(err as Error)?.message || err}); retry ${attempt + 1}/${retryDelaysMs.length}`);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      stream?.destroy();
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
  }
}

/** Opens the file, giving up as soon as `signal` aborts even if storage never answers. */
function openStream(storage: ReadStreamSource, key: string, start: number, signal: AbortSignal): Promise<Readable> {
  return new Promise<Readable>((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    storage.readStream(key, { start, signal }).then((stream) => {
      // Destroying a stream nobody reads yet must not end the process.
      stream.on('error', () => {});
      if (signal.aborted) stream.destroy();
      else resolve(stream);
    }, reject);
  });
}

/** Reads a whole stored file into memory, with the same recovery as `readResumable`. */
export async function readFileResumable(
  storage: ReadStreamSource,
  key: string,
  options?: ResumableReadOptions,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of readResumable(storage, key, options)) chunks.push(chunk);
  return Buffer.concat(chunks);
}
