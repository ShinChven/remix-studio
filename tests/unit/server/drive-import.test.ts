// Listing and downloading project bundles from connected drives.
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DriveAuthError, DriveFactory, DriveNotFoundError, isDriveItemId, type DriveFileHandle } from '../../../server/services/drive';
import { driveErrorAnswer } from '../../../server/services/drive/connections';
import { downloadDriveFile } from '../../../server/services/drive/download';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Answers fetch from a list of handlers, and records every request. */
function stubFetch(answer: (url: URL, init: RequestInit) => Response) {
  const calls: { url: URL; headers: Headers }[] = [];
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url, headers: new Headers(init.headers) });
    return answer(url, init);
  });
  return calls;
}

beforeEach(() => {
  for (const key of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'MICROSOFT_CLIENT_ID', 'MICROSOFT_CLIENT_SECRET']) vi.stubEnv(key, 'test');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Google Drive', () => {
  const drive = () => DriveFactory.getProvider('google-drive');
  const session = { refreshToken: 'refresh' };

  test('lists zip archives and pages through them', async () => {
    const calls = stubFetch((url) =>
      url.hostname === 'oauth2.googleapis.com'
        ? json({ access_token: 'access' })
        : json({ nextPageToken: 'page-2', files: [{ id: 'a', name: 'Trip_Project.zip', size: '2048', modifiedTime: '2026-12-01T00:00:00Z' }] }),
    );
    expect(await drive().list(session, { cursor: 'page-1' })).toEqual({
      entries: [{ id: 'a', name: 'Trip_Project.zip', kind: 'file', size: 2048, modifiedAt: '2026-12-01T00:00:00Z' }],
      nextCursor: 'page-2',
    });
    const listing = calls[1];
    expect(listing.headers.get('authorization')).toBe('Bearer access');
    expect(listing.url.searchParams.get('pageToken')).toBe('page-1');
    expect(listing.url.searchParams.get('q')).toContain("mimeType = 'application/zip'");
    expect(listing.url.searchParams.get('q')).toContain('trashed = false');
  });

  test('a refused refresh token asks for a reconnect, a missing file does not', async () => {
    stubFetch(() => json({ error: 'invalid_grant' }, 400));
    await expect(drive().list(session, {})).rejects.toBeInstanceOf(DriveAuthError);
    stubFetch((url) => (url.hostname === 'oauth2.googleapis.com' ? json({ access_token: 'access' }) : json({}, 404)));
    await expect(drive().openFile(session, 'gone')).rejects.toBeInstanceOf(DriveNotFoundError);
  });
});

describe('OneDrive', () => {
  const drive = () => DriveFactory.getProvider('onedrive');
  const session = { refreshToken: 'refresh-1' };
  const token = () => json({ access_token: 'access', refresh_token: 'refresh-2' });
  const isToken = (url: URL) => url.hostname === 'login.microsoftonline.com';

  test('lists folders and zips only, and reads past pages with nothing to show', async () => {
    const calls = stubFetch((url) => {
      if (isToken(url)) return token();
      if (!url.searchParams.get('$skiptoken')) {
        return json({ value: [{ id: '1', name: 'photo.jpg', file: {} }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/drive/root/children?$top=200&$skiptoken=next%2Bone' });
      }
      return json({
        value: [
          { id: 'A!1', name: 'Bundles', folder: {}, lastModifiedDateTime: '2026-12-02T00:00:00Z' },
          { id: 'A!2', name: 'Trip.ZIP', size: 10, file: {}, lastModifiedDateTime: '2026-12-01T00:00:00Z' },
          { id: 'A!3', name: 'Shared', folder: {}, remoteItem: {} },
          { id: 'A!4', name: 'zipped.txt', file: {} },
        ],
        '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/drive/root/children?%24skiptoken=two',
      });
    });
    const saved = vi.fn();
    const result = await drive().list(session, { onTokenRefresh: saved });
    expect(result.entries.map((entry) => [entry.id, entry.kind])).toEqual([['A!1', 'folder'], ['A!2', 'file']]);
    expect(result.nextCursor).toBe('two');
    expect(calls[2].url.searchParams.get('$skiptoken')).toBe('next+one');
    expect(saved).toHaveBeenCalledWith(expect.objectContaining({ refreshToken: 'refresh-2' }));
  });

  test('opens a folder by id', async () => {
    const calls = stubFetch((url) => (isToken(url) ? token() : json({ value: [] })));
    expect(await drive().list(session, { folderId: 'A!1' })).toEqual({ entries: [], nextCursor: null });
    expect(decodeURIComponent(calls[1].url.pathname)).toBe('/v1.0/me/drive/items/A!1/children');
  });

  test('downloads through the signed link, without the bearer token', async () => {
    const calls = stubFetch((url) => {
      if (isToken(url)) return token();
      if (url.hostname === 'graph.microsoft.com') return json({ id: 'A!2', name: 'Trip.zip', size: 10, file: {}, '@microsoft.graph.downloadUrl': 'https://files.example/signed' });
      return new Response('data', { status: 206 });
    });
    const file = await drive().openFile(session, 'A!2');
    expect(file).toMatchObject({ id: 'A!2', name: 'Trip.zip', size: 10 });
    await file.read(4);
    const download = calls.at(-1)!;
    expect(download.url.href).toBe('https://files.example/signed');
    expect(download.headers.get('authorization')).toBeNull();
    expect(download.headers.get('range')).toBe('bytes=4-');
  });

  test('a folder cannot be opened as a file', async () => {
    stubFetch((url) => (isToken(url) ? token() : json({ id: 'A!1', name: 'Bundles', folder: {} })));
    await expect(drive().openFile(session, 'A!1')).rejects.toBeInstanceOf(DriveNotFoundError);
  });
});

test('item ids cannot reach outside their path segment', () => {
  expect(isDriveItemId('01ABC-_!9')).toBe(true);
  for (const id of ['', '..', 'a/b', 'a?b', "a' or '", 'x'.repeat(300), 7, undefined]) expect(isDriveItemId(id)).toBe(false);
});

test('a drive failure is never answered as 401, which the client takes as its own session ending', () => {
  expect(driveErrorAnswer(new DriveAuthError('reconnect')).status).toBe(409);
  expect(driveErrorAnswer(new DriveNotFoundError('gone')).status).toBe(404);
  expect(driveErrorAnswer(new TypeError('fetch failed'))).toEqual({ status: 502, message: 'Could not reach the drive. Please try again.' });
});

describe('downloading', () => {
  const content = Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 251));
  let dir: string;
  let server: http.Server;
  let requests: string[];
  /** What to do with each request in turn; the last one repeats. */
  let behaviour: Array<'whole' | 'cut' | 'stall' | 'ignore-range' | 'refuse'>;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'drive-download-'));
    requests = [];
    server = http.createServer((req, res) => {
      const act = behaviour[Math.min(requests.length, behaviour.length - 1)];
      requests.push(req.headers.range ?? '');
      if (act === 'refuse') return void res.writeHead(503).end();
      const start = act === 'ignore-range' ? 0 : Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0);
      const body = content.subarray(start);
      res.writeHead(act === 'ignore-range' ? 200 : 206, { 'Content-Length': body.length });
      if (act === 'whole' || act === 'ignore-range') return void res.end(body);
      res.write(body.subarray(0, 100_000), () => { if (act === 'cut') setTimeout(() => res.destroy(), 20); });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  });

  const run = (size = content.length) => {
    const destination = path.join(dir, 'bundle.zip');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const open = vi.fn(async (): Promise<DriveFileHandle> => ({
      id: 'x', name: 'bundle.zip', size,
      read: (start, signal) => fetch(url, { headers: { Range: `bytes=${start}-` }, signal }),
    }));
    const progress: number[] = [];
    const done = downloadDriveFile({ open, destination, onProgress: (received) => void progress.push(received), idleTimeoutMs: 150, retryDelayMs: 1 });
    return { done, destination, open, progress };
  };

  test('saves the whole file and reports progress', async () => {
    behaviour = ['whole'];
    const { done, destination, progress } = run();
    await done;
    expect((await fs.readFile(destination)).equals(content)).toBe(true);
    expect(progress.at(-1)).toBe(content.length);
  });

  test('resumes a dropped and a stalled connection where it stopped', async () => {
    behaviour = ['cut', 'stall', 'whole'];
    const { done, destination, open } = run();
    await done;
    expect((await fs.readFile(destination)).equals(content)).toBe(true);
    expect(requests[0]).toBe('bytes=0-');
    expect(requests).toHaveLength(3);
    expect(Number(/\d+/.exec(requests[1])![0])).toBeGreaterThan(0);
    // Reopened every time: links and tokens expire during long transfers.
    expect(open).toHaveBeenCalledTimes(3);
  });

  test('gives up after repeated failures without progress', async () => {
    behaviour = ['refuse'];
    await expect(run().done).rejects.toThrow('the drive answered 503');
    expect(requests).toHaveLength(5);
  });

  test('never appends a full answer to a partial file', async () => {
    behaviour = ['cut', 'ignore-range'];
    await expect(run().done).rejects.toThrow('could not resume');
    expect(requests).toHaveLength(2);
  });

  test('refuses an empty file, and one larger than reported', async () => {
    behaviour = ['whole'];
    await expect(run(0).done).rejects.toThrow('is empty');
    await expect(run(1_000).done).rejects.toThrow('larger than the drive reported');
  });
});
