/** Regression coverage for the browser-side Ultra HDR compositor's composite cache. No API/DB. */
import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { afterEach, test, vi } from 'vitest';
import { composeUltraHdrUrl } from '../../../src/lib/ultra-hdr-compositor';
import type { UltraHdrGainMapMetadata } from '../../../src/types';

// The smallest byte runs the compositor accepts as JPEG: SOI, one marker byte pair, EOI.
const jpeg = (tag: number) => new Uint8Array([0xff, 0xd8, 0xff, 0xfe, 0x00, 0x03, tag, 0xff, 0xd9]);

const files: Record<string, Uint8Array> = {
  'https://cdn.test/a.jpg': jpeg(0xa1),
  'https://cdn.test/b.jpg': jpeg(0xb2),
  'https://cdn.test/b-gain.jpg': jpeg(0xc3),
};

const metadata: UltraHdrGainMapMetadata = { maxContentBoost: 4, minContentBoost: 1, hdrCapacityMax: 2, channels: 1 };

afterEach(() => {
  vi.unstubAllGlobals();
});

async function bytesOf(blobUrl: string): Promise<Uint8Array> {
  return new Uint8Array(await resolveObjectURL(blobUrl)!.arrayBuffer());
}

const contains = (haystack: Uint8Array, needle: Uint8Array) => Buffer.from(haystack).includes(Buffer.from(needle));

test('a composite cached under an item key is never reused for another base image', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    const body = files[url];
    return body ? new Response(body as BodyInit) : new Response(null, { status: 404 });
  });
  const key = 'item-b:hash-1';

  // While a lightbox swaps images, item B's gain map can be paired with item A's image under B's key.
  const mismatched = await composeUltraHdrUrl('https://cdn.test/a.jpg', 'https://cdn.test/b-gain.jpg', metadata, key);
  const correct = await composeUltraHdrUrl('https://cdn.test/b.jpg', 'https://cdn.test/b-gain.jpg', metadata, key);

  assert.notEqual(correct, mismatched);
  const bytes = await bytesOf(correct);
  assert.ok(contains(bytes, files['https://cdn.test/b.jpg'].subarray(2, 7)), 'composite carries item B’s own image');
  assert.ok(!contains(bytes, files['https://cdn.test/a.jpg'].subarray(2, 7)), 'composite carries no part of item A’s image');

  // The same pair is still served from the cache.
  assert.equal(await composeUltraHdrUrl('https://cdn.test/b.jpg', 'https://cdn.test/b-gain.jpg', metadata, key), correct);
});
