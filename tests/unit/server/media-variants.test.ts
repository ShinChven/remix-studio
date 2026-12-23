import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Job } from '../../../src/types';
import { signJobs } from '../../../server/routes/projects';
import { findSiblingVariants, ReferenceThumbnails } from '../../../server/services/media-variants';

afterEach(() => { vi.useRealTimers(); });

function fakeStorage(files: string[]) {
  return {
    listObjects: vi.fn(async (prefix: string) => files.filter((file) => file.startsWith(prefix))),
    getBucketName: () => 'bucket',
    getPresignedUrl: vi.fn(async (key: string) => `https://s3.test/bucket/${key}?signed`),
    getSize: vi.fn(async () => undefined),
  };
}

function fakePrisma(records: { value: string; thumbnailUrl: string; optimizedUrl?: string }[] = []) {
  return {
    workflowItem: { findMany: vi.fn(async ({ where }: any) => records.filter((record) => where.value.in.includes(record.value))) },
    libraryItem: { findMany: vi.fn(async () => []) },
    albumItem: { findMany: vi.fn(async () => []) },
  };
}

const lookup = (prisma: ReturnType<typeof fakePrisma>, storage: ReturnType<typeof fakeStorage>) =>
  new ReferenceThumbnails({ prisma: prisma as any, storage });

describe('findSiblingVariants', () => {
  const find = (key: string, files: string[]) => findSiblingVariants(fakeStorage(files), key);

  test('finds copies with the file\'s extension and as JPEG', async () => {
    expect(await find('u/p/a.png', ['u/p/a.png', 'u/p/a.thumb.png', 'u/p/a.opt.png']))
      .toEqual({ thumbnailUrl: 'u/p/a.thumb.png', optimizedUrl: 'u/p/a.opt.png' });
    expect(await find('u/p/a.mp4', ['u/p/a.mp4', 'u/p/a.thumb.jpg'])).toEqual({ thumbnailUrl: 'u/p/a.thumb.jpg', optimizedUrl: undefined });
  });

  test('takes no other file\'s copies', async () => {
    expect(await find('u/p/a.png', ['u/p/a.png', 'u/p/a2.thumb.jpg', 'u/p/a.b.thumb.jpg'])).toEqual({ thumbnailUrl: undefined, optimizedUrl: undefined });
    expect(await find('u/p.x/noext', ['u/p.x/noext', 'u/p.thumb.jpg'])).toEqual({});
  });
});

describe('ReferenceThumbnails', () => {
  test('uses the copies a record names, and looks in storage only for the rest', async () => {
    const storage = fakeStorage(['u/p/b.png', 'u/p/b.thumb.jpg']);
    const found = await lookup(fakePrisma([{ value: 'u/p/a.png', thumbnailUrl: 'u/p/a.thumb.jpg' }]), storage).find('u', ['u/p/a.png', 'u/p/b.png', 'u/p/c.png']);
    expect(Object.fromEntries(found)).toEqual({ 'u/p/a.png': 'u/p/a.thumb.jpg', 'u/p/b.png': 'u/p/b.thumb.jpg' });
    expect(storage.listObjects.mock.calls.map(([prefix]) => prefix)).toEqual(['u/p/b.', 'u/p/c.']);
  });

  test('never looks at, or names, files outside the account', async () => {
    const prisma = fakePrisma([{ value: 'u/p/a.png', thumbnailUrl: 'other/p/a.thumb.jpg' }]);
    const storage = fakeStorage(['other/p/x.png', 'other/p/x.thumb.jpg']);
    const found = await lookup(prisma, storage).find('u', ['other/p/x.png', 'u/../other/p/x.png', 'https://example.com/x.png', 'u/p/a.png']);
    expect(found.size).toBe(0);
    expect(storage.listObjects.mock.calls).toEqual([['u/p/a.']]);
  });

  test('remembers answers, also that a file has no thumbnail, for ten minutes', async () => {
    vi.useFakeTimers();
    const prisma = fakePrisma();
    const storage = fakeStorage(['u/p/a.png', 'u/p/a.thumb.jpg', 'u/p/b.png']);
    const thumbnails = lookup(prisma, storage);
    const keys = ['u/p/a.png', 'u/p/b.png'];
    for (let refresh = 0; refresh < 3; refresh++) {
      expect(Object.fromEntries(await thumbnails.find('u', keys))).toEqual({ 'u/p/a.png': 'u/p/a.thumb.jpg' });
    }
    expect(storage.listObjects).toHaveBeenCalledTimes(2);
    expect(prisma.workflowItem.findMany).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(10 * 60_000 + 1);
    await thumbnails.find('u', keys);
    expect(storage.listObjects).toHaveBeenCalledTimes(4);
  });

  test('a failed lookup leaves the list working', async () => {
    const prisma = fakePrisma();
    prisma.workflowItem.findMany.mockRejectedValueOnce(new Error('database down'));
    const thumbnails = lookup(prisma, fakeStorage(['u/p/a.png', 'u/p/a.thumb.jpg']));
    expect((await thumbnails.find('u', ['u/p/a.png'])).size).toBe(0);
    expect((await thumbnails.find('u', ['u/p/a.png'])).size).toBe(1);
  });
});

describe('signJobs', () => {
  const job = (id: string, more: Partial<Job>): Job => ({ id, prompt: id, status: 'pending', ...more } as Job);

  test('gives each reference image its thumbnail and signs a shared file once', async () => {
    const storage = fakeStorage(['u/p/ref.png', 'u/p/ref.thumb.jpg', 'u/p/bare.png']);
    const jobs = [
      job('one', { imageContexts: ['u/p/ref.png', 'u/p/bare.png'] }),
      job('two', { imageContexts: ['u/p/ref.png'] }),
      job('three', { imageContexts: ['u/p/bare.png'] }),
      job('four', {}),
    ];
    const signed = await signJobs('u', jobs, storage as any, lookup(fakePrisma(), storage));

    const url = (key: string) => `https://s3.test/bucket/${key}?signed`;
    expect(signed[0].imageContexts).toEqual([url('u/p/ref.png'), url('u/p/bare.png')]);
    expect(signed[0].imageContextThumbnails).toEqual([url('u/p/ref.thumb.jpg'), null]);
    expect(signed[1].imageContextThumbnails).toEqual([url('u/p/ref.thumb.jpg')]);
    expect(signed[2].imageContextThumbnails).toBeUndefined();
    expect(signed[3].imageContextThumbnails).toBeUndefined();
    expect(storage.getPresignedUrl).toHaveBeenCalledTimes(3);
  });
});
