import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough, Readable } from 'node:stream';
import { describe, expect, test } from 'vitest';
import { readFileResumable, readResumable } from '../../../server/storage/resumable-read';
import { S3Storage } from '../../../server/storage/s3-storage';

const FAST = { idleTimeoutMs: 60, retryDelaysMs: [1, 1, 1] };
const FILE = crypto.randomBytes(100_000);

/** Storage whose nth connection behaves as `connections[n]` says; later ones serve the rest of the file. */
function storageWith(...connections: Array<(rest: Buffer, signal?: AbortSignal) => Readable | Promise<Readable>>) {
  const starts: number[] = [];
  return {
    starts,
    readStream: async (_key: string, { start = 0, signal }: { start?: number; signal?: AbortSignal } = {}) => {
      const rest = FILE.subarray(start);
      const connect = connections[starts.length] ?? ((bytes: Buffer) => Readable.from([bytes]));
      starts.push(start);
      return connect(rest, signal);
    },
  };
}

/** Sends the first bytes, then breaks. */
const breaksAfter = (bytes: number, message = 'aborted') => (rest: Buffer) =>
  Readable.from((async function* () {
    yield rest.subarray(0, bytes);
    throw new Error(message);
  })());

/** Sends the first bytes, then nothing more. */
const stallsAfter = (bytes: number) => (rest: Buffer) => {
  const stream = new PassThrough();
  stream.write(rest.subarray(0, bytes));
  return stream;
};

const refuses = (httpStatusCode: number, message: string) => () => {
  throw Object.assign(new Error(message), { $metadata: { httpStatusCode } });
};

describe('readResumable', () => {
  test('picks up after a broken connection and a stalled one', async () => {
    const storage = storageWith(breaksAfter(30_000), stallsAfter(20_000));
    const file = await readFileResumable(storage, 'k', FAST);
    expect(file.equals(FILE)).toBe(true);
    expect(storage.starts).toEqual([0, 30_000, 50_000]);
  });

  test('tries again when storage does not answer', async () => {
    const storage = storageWith(() => new Promise<Readable>(() => {}));
    const file = await readFileResumable(storage, 'k', FAST);
    expect(file.equals(FILE)).toBe(true);
    expect(storage.starts).toEqual([0, 0]);
  });

  test('does not take a slow reader for a stall', async () => {
    const storage = storageWith((rest) => Readable.from([rest.subarray(0, 50_000), rest.subarray(50_000)]));
    const chunks: Buffer[] = [];
    for await (const chunk of readResumable(storage, 'k', FAST)) {
      chunks.push(chunk);
      await new Promise((resolve) => setTimeout(resolve, FAST.idleTimeoutMs * 2));
    }
    expect(Buffer.concat(chunks).equals(FILE)).toBe(true);
    expect(storage.starts).toEqual([0]);
  });

  test('lets a slow file finish as long as data keeps coming', async () => {
    const storage = storageWith((rest) => Readable.from((async function* () {
      for (let at = 0; at < rest.length; at += 10_000) {
        await new Promise((resolve) => setTimeout(resolve, FAST.idleTimeoutMs / 4));
        yield rest.subarray(at, at + 10_000);
      }
    })()));
    const file = await readFileResumable(storage, 'k', FAST);
    expect(file.equals(FILE)).toBe(true);
    expect(storage.starts).toEqual([0]);
  });

  test('does not ask again for a file that is not there', async () => {
    const storage = storageWith(refuses(404, 'The specified key does not exist.'));
    await expect(readFileResumable(storage, 'k', FAST)).rejects.toThrow('The specified key does not exist.');
    expect(storage.starts).toEqual([0]);
  });

  test('gives up with the last error once its retries are spent', async () => {
    const stall = stallsAfter(10);
    const storage = storageWith(stall, stall, stall, stall);
    await expect(readFileResumable(storage, 'k', FAST)).rejects.toThrow('Idle timeout reading the file');
    expect(storage.starts).toEqual([0, 10, 20, 30]);
  });

  test('reports what was wrong with a file that had fully arrived', async () => {
    const storage = storageWith(breaksAfter(FILE.length, 'Checksum mismatch'), refuses(416, 'The requested range is not satisfiable'));
    await expect(readFileResumable(storage, 'k', FAST)).rejects.toThrow('Checksum mismatch');
  });

  test('ends at once when aborted, whether opening or reading', async () => {
    for (const connect of [() => new Promise<Readable>(() => {}), stallsAfter(10)]) {
      const storage = storageWith(connect);
      const controller = new AbortController();
      const read = readFileResumable(storage, 'k', { signal: controller.signal });
      setTimeout(() => controller.abort(new Error('export deleted')), 10);
      await expect(read).rejects.toThrow('export deleted');
      expect(storage.starts).toEqual([0]);
    }
  });

  test('resumes a real S3 download with a byte range', async () => {
    const ranges: Array<string | undefined> = [];
    const server = http.createServer((req, res) => {
      ranges.push(req.headers.range);
      const start = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0);
      res.writeHead(start ? 206 : 200, {
        'content-length': FILE.length - start,
        ...(start ? { 'content-range': `bytes ${start}-${FILE.length - 1}/${FILE.length}` } : {}),
      });
      if (ranges.length > 1) res.end(FILE.subarray(start));
      else res.write(FILE.subarray(0, 40_000), () => setTimeout(() => res.destroy(), 20));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const storage = new S3Storage({
        endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        region: 'us-east-1',
        accessKeyId: 'id',
        secretAccessKey: 'secret',
        bucket: 'b',
      });
      const file = await readFileResumable(storage, 'k', { ...FAST, idleTimeoutMs: 5_000 });
      expect(file.equals(FILE)).toBe(true);
      expect(ranges).toEqual([undefined, 'bytes=40000-']);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
