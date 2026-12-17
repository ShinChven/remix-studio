import { describe, expect, test } from 'vitest';
import { selectThreadsMedia, selectXMedia, type MediaKind } from '../../../server/services/social';
import { mediaKind } from '../../../server/queue/post-manager';

const items = (...kinds: MediaKind[]) => kinds.map((type, index) => ({ id: `m${index}`, type }));
const ids = (list: { id: string }[]) => list.map((item) => item.id);

describe('selectXMedia', () => {
  test('keeps up to 20 images in order', () => {
    const post = items(...Array<MediaKind>(25).fill('image'));
    const kept = selectXMedia(post);
    expect(kept).toHaveLength(20);
    expect(ids(kept)).toEqual(ids(post.slice(0, 20)));
  });

  test('sends a leading video or GIF on its own', () => {
    expect(ids(selectXMedia(items('video', 'image', 'image')))).toEqual(['m0']);
    expect(ids(selectXMedia(items('gif', 'video')))).toEqual(['m0']);
  });

  test('drops videos and GIFs that follow images', () => {
    expect(ids(selectXMedia(items('image', 'video', 'image', 'gif')))).toEqual(['m0', 'm2']);
  });

  test('keeps nothing from a post without media', () => {
    expect(selectXMedia([])).toEqual([]);
  });
});

describe('selectThreadsMedia', () => {
  test('keeps the first 20 items, images and videos alike', () => {
    const post = items(...Array<MediaKind>(22).fill('image').map((kind, i) => (i % 3 === 0 ? 'video' : kind)));
    expect(ids(selectThreadsMedia(post))).toEqual(ids(post.slice(0, 20)));
  });
});

describe('mediaKind', () => {
  test('prefers the stored type, then the MIME type', () => {
    expect(mediaKind({ type: 'gif', mimeType: 'image/png' })).toBe('gif');
    expect(mediaKind({ type: null, mimeType: 'video/mp4' })).toBe('video');
    expect(mediaKind({ type: 'unknown', mimeType: 'image/gif' })).toBe('gif');
    expect(mediaKind({})).toBe('image');
  });
});
