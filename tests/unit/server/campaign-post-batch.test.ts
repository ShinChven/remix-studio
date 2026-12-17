import { describe, expect, test, vi } from 'vitest';
import { CampaignPostBatchQueue, type CampaignPostBatchJob } from '../../../server/services/campaign-post-batch';
import { StorageLimitError, type CampaignMediaService, type ImportSource } from '../../../server/services/campaign-media';

const album = (itemId: string): ImportSource => ({ kind: 'album', projectId: 'p1', itemId });
const resolvedFor = (source: ImportSource) => ({ source, mediaType: 'image' as const, rawValue: `raw/${source.itemId}.png` });

function fakeMedia(overrides: Record<string, unknown> = {}) {
  let next = 0;
  const media = {
    resolveImportSources: vi.fn(async (_userId: string, sources: ImportSource[]) => {
      if (sources.some((source) => source.itemId === 'missing')) throw new Error('Media item not found or unsupported');
      return sources.map(resolvedFor);
    }),
    createMediaPost: vi.fn(async (_userId: string, _campaignId: string, post: { media: unknown[] }) => ({
      postId: `post-${++next}`,
      media: post.media.map((_, index) => ({ id: `media-${next}-${index}`, watermarked: true })),
    })),
  };
  Object.assign(media, overrides);
  return media as unknown as CampaignMediaService & Pick<typeof media, 'resolveImportSources' | 'createMediaPost'>;
}

const job = (itemId: string, items: string[], content?: string): CampaignPostBatchJob => ({
  itemId,
  label: `Post ${itemId}`,
  content,
  media: items.map((id) => ({ kind: 'import' as const, source: album(id) })),
});

describe('CampaignPostBatchQueue', () => {
  test('creates one post per job, with every media item in order', async () => {
    const campaignMedia = fakeMedia();
    const onPostCreated = vi.fn();
    const queue = new CampaignPostBatchQueue({ campaignMedia, onPostCreated });

    const task = queue.enqueue({ userId: 'u1', campaignId: 'c1', jobs: [job('1', ['a', 'b', 'c'], 'hello'), job('2', ['b'])], watermarkSetting: null });
    const done = await queue.wait('u1', task.id, 5000);

    expect(done?.status).toBe('completed');
    expect(done?.results.map((r) => [r.ok, r.mediaIds?.length, r.watermarkedCount])).toEqual([[true, 3, 3], [true, 1, 1]]);
    // Each source is resolved once for the whole batch, even when posts share it.
    expect(campaignMedia.resolveImportSources).toHaveBeenCalledTimes(1);
    expect(campaignMedia.resolveImportSources.mock.calls[0][1]).toHaveLength(3);

    const firstPost = campaignMedia.createMediaPost.mock.calls.find(([, , post]) => (post as { content?: string }).content === 'hello') as any;
    expect(firstPost?.[2].media.map((m: any) => m.item.rawValue)).toEqual(['raw/a.png', 'raw/b.png', 'raw/c.png']);
    expect(onPostCreated).toHaveBeenCalledTimes(2);
  });

  test('a missing item fails only the posts that use it', async () => {
    const queue = new CampaignPostBatchQueue({ campaignMedia: fakeMedia() });
    const task = queue.enqueue({ userId: 'u1', campaignId: 'c1', jobs: [job('1', ['a']), job('2', ['a', 'missing'])], watermarkSetting: null });
    const done = await queue.wait('u1', task.id, 5000);

    expect(done?.results.find((r) => r.itemId === '1')?.ok).toBe(true);
    expect(done?.results.find((r) => r.itemId === '2')).toMatchObject({ ok: false, status: 'failed' });
  });

  test('after the storage limit is hit, the remaining posts fail without trying', async () => {
    const campaignMedia = fakeMedia({
      createMediaPost: vi.fn(async () => {
        throw new StorageLimitError(1, 5);
      }) as any,
    });
    const queue = new CampaignPostBatchQueue({ campaignMedia, maxPostConcurrency: 1 });
    const task = queue.enqueue({ userId: 'u1', campaignId: 'c1', jobs: [job('1', ['a']), job('2', ['b']), job('3', ['c'])], watermarkSetting: null });
    const done = await queue.wait('u1', task.id, 5000);

    expect(done?.results.every((r) => r.status === 'failed')).toBe(true);
    expect(campaignMedia.createMediaPost).toHaveBeenCalledTimes(1);
  });

  test('a task is only visible to the user who started it', async () => {
    const queue = new CampaignPostBatchQueue({ campaignMedia: fakeMedia() });
    const task = queue.enqueue({ userId: 'u1', campaignId: 'c1', jobs: [job('1', ['a'])], watermarkSetting: null });
    expect(queue.get('u2', task.id)).toBeUndefined();
    expect(await queue.wait('u2', task.id, 10)).toBeUndefined();
    expect(queue.get('u1', task.id)?.id).toBe(task.id);
  });
});
