import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Job } from '../../../src/types';
import { withStableJobUrls } from '../../../src/v2/lib/stableAlbumUrls';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); });

/** An hour-long presigned URL, signed some minutes ago. */
function signed(key: string, minutesAgo = 0, signature = `sig-${minutesAgo}`) {
  const date = new Date(NOW - minutesAgo * 60_000).toISOString().replace(/[-:]|\.\d{3}/g, '');
  return `https://s3.test/bucket/${key}?X-Amz-Date=${date}&X-Amz-Expires=3600&X-Amz-Signature=${signature}`;
}

const job = (id: string, more: Partial<Job> = {}): Job => ({ id, prompt: id, status: 'pending', ...more } as Job);

test('a refresh keeps every URL that is still good', () => {
  const at = (minutesAgo: number) => job('a', {
    imageUrl: signed('a.png', minutesAgo),
    thumbnailUrl: signed('a.thumb.jpg', minutesAgo),
    optimizedUrl: signed('a.opt.jpg', minutesAgo),
    imageContexts: [signed('ref.png', minutesAgo), signed('plain.png', minutesAgo)],
    imageContextThumbnails: [signed('ref.thumb.jpg', minutesAgo), null],
    videoContexts: [signed('ref.mp4', minutesAgo)],
    audioContexts: [signed('ref.mp3', minutesAgo)],
  });
  const current = [at(5)];
  expect(withStableJobUrls(current, [at(0)])).toBe(current);
});

test('a changed job is replaced but keeps its URLs, and the others keep their objects', () => {
  const current = [job('a', { imageContexts: [signed('ref.png', 5)] }), job('b')];
  const next = withStableJobUrls(current, [job('a', { status: 'processing', imageContexts: [signed('ref.png')] }), job('b')]);
  expect(next).not.toBe(current);
  expect(next[0]).toMatchObject({ status: 'processing', imageContexts: [signed('ref.png', 5)] });
  expect(next[1]).toBe(current[1]);
});

test('a job new to the list reuses the reference images other jobs have loaded', () => {
  const current = [job('a', { imageContexts: [signed('ref.png', 5)], imageContextThumbnails: [signed('ref.thumb.jpg', 5)] })];
  const fresh = ['a', 'b'].map((id) => job(id, { imageContexts: [signed('ref.png')], imageContextThumbnails: [signed('ref.thumb.jpg')] }));
  const next = withStableJobUrls(current, fresh);
  expect(next[0]).toBe(current[0]);
  expect(next[1]).toMatchObject({ imageContexts: [signed('ref.png', 5)], imageContextThumbnails: [signed('ref.thumb.jpg', 5)] });
});

test('a URL about to expire, another file and an unsigned URL are taken fresh', () => {
  const current = [job('a', { imageContexts: [signed('old.png', 55), signed('one.png', 5), 'https://example.com/a.png?v=1'] })];
  const contexts = [signed('old.png'), signed('two.png'), 'https://example.com/a.png?v=2'];
  expect(withStableJobUrls(current, [job('a', { imageContexts: contexts })])[0].imageContexts).toEqual(contexts);
});

test('a list that lost or reordered jobs is a new list', () => {
  const current = [job('a'), job('b')];
  expect(withStableJobUrls(current, [job('b')])).toEqual([job('b')]);
  expect(withStableJobUrls(current, [job('b'), job('a')]).map((item) => item.id)).toEqual(['b', 'a']);
});
