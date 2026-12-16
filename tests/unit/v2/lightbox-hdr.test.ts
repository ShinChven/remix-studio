/** An open lightbox picking up gain maps that finish while it is open. No API/DB. */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { pruneLightboxEntries, refreshLightboxHdr } from '../../../src/v2/lib/lightboxHdr';
import type { AlbumItem, AlbumItemHdrInfo } from '../../../src/types';

const metadata = { maxContentBoost: 4, minContentBoost: 1, hdrCapacityMax: 2, channels: 1 } as AlbumItemHdrInfo['gainMapMetadata'];

const hdr = (id: string, status: AlbumItemHdrInfo['status'], url?: string): AlbumItemHdrInfo => ({
  id: `hdr-${id}`,
  albumItemId: id,
  stops: 2,
  knee: 0.5,
  curve: 1,
  sat: 0.2,
  gainMapQuality: 95,
  gainMapScale: 1,
  paramsHash: 'p1',
  status,
  ...(status === 'ready' ? { optGainMapUrl: url ?? `https://cdn.test/${id}-gain.jpg`, gainMapMetadata: metadata, generatedHash: 'p1' } : {}),
} as AlbumItemHdrInfo);

const item = (id: string, h?: AlbumItemHdrInfo) => ({ id, imageUrl: `${id}.jpg`, hdr: h } as AlbumItem);

test('an image whose gain map finishes is updated in the open lightbox', () => {
  const current = [hdr('a', 'pending'), hdr('b', 'ready')];
  const next = refreshLightboxHdr(['a', 'b'], current, [item('a', hdr('a', 'ready')), item('b', hdr('b', 'ready'))]);
  assert.notEqual(next, current);
  assert.equal(next?.[0]?.status, 'ready');
  assert.equal(next?.[1], current[1]);
});

test('a re-signed URL for the same gain map keeps the old entry', () => {
  const current = [hdr('a', 'ready', 'https://cdn.test/a-gain.jpg?sig=1')];
  const next = refreshLightboxHdr(['a'], current, [item('a', hdr('a', 'ready', 'https://cdn.test/a-gain.jpg?sig=2'))]);
  assert.equal(next, current);
});

test('items missing from the refreshed page keep what they had', () => {
  const current = [hdr('a', 'ready'), null];
  const next = refreshLightboxHdr(['a', 'b'], current, [item('b')]);
  assert.equal(next, current);
});

test('deleting an item keeps every remaining image with its own gain map', () => {
  const current = {
    images: ['a.jpg', 'b.jpg', 'c.jpg'],
    albumItemIds: ['a', 'b', 'c'],
    hdrItems: [hdr('a', 'ready'), null, hdr('c', 'ready')],
    index: 1,
  };
  const next = pruneLightboxEntries(current, new Set(['b']), new Set());
  assert.deepEqual(next?.images, ['a.jpg', 'c.jpg']);
  assert.deepEqual(next?.albumItemIds, ['a', 'c']);
  assert.deepEqual(next?.hdrItems?.map((h) => h?.albumItemId ?? null), ['a', 'c']);
  assert.equal(next?.index, 1);
});

test('deleting the last remaining item closes the lightbox, an unrelated one changes nothing', () => {
  const current = { images: ['a.jpg'], albumItemIds: ['a'], hdrItems: [hdr('a', 'ready')], index: 0 };
  assert.equal(pruneLightboxEntries(current, new Set(['a']), new Set()), null);
  assert.equal(pruneLightboxEntries(current, new Set(['z']), new Set()), current);
});
