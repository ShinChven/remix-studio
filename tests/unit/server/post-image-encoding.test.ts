import sharp from 'sharp';
import { describe, expect, test, vi } from 'vitest';

// Real-size images go through several encodes; give them room on slow CI.
const SLOW = 60_000;
import {
  encodePostImage,
  fitImageToBudget,
  ImageBudgetError,
  POST_IMAGE_MAX_DIMENSION,
  POST_IMAGE_STORED_MAX_BYTES,
  THREADS_IMAGE_MAX_BYTES,
  X_IMAGE_UPLOAD_MAX_BYTES,
} from '../../../server/utils/post-image-encoding';
import { PostManager, selectPublishKey } from '../../../server/queue/post-manager';
import type { PostWatermarkConfig } from '../../../server/utils/watermark';

/** Random pixels: the hardest thing for JPEG to compress. */
function noise(width: number, height: number, amplitude = 255) {
  const pixels = Buffer.alloc(width * height * 3);
  for (let i = 0; i < pixels.length; i++) pixels[i] = Math.floor(Math.random() * amplitude);
  return sharp(pixels, { raw: { width, height, channels: 3 } });
}

/** A smooth picture with fine detail, closer to a real render than noise. */
function scene(width: number, height: number) {
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      pixels[i] = (x * 255) / width;
      pixels[i + 1] = (y * 255) / height;
      pixels[i + 2] = 128 + 60 * Math.sin(x / 7) * Math.cos(y / 11) + Math.random() * 20;
    }
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } });
}

const watermark: PostWatermarkConfig = {
  enabled: true,
  text: '[Test]',
  position: 'center',
  padding: 32,
  fontSize: 96,
  opacity: 1,
  color: '#ffffff',
};

describe('the X upload budget', () => {
  test('leaves room for base64, which X counts against its 5 MB limit', () => {
    const base64Bytes = Math.ceil(X_IMAGE_UPLOAD_MAX_BYTES / 3) * 4;
    expect(base64Bytes).toBeLessThan(5_000_000);
    expect(POST_IMAGE_STORED_MAX_BYTES).toBeLessThanOrEqual(X_IMAGE_UPLOAD_MAX_BYTES);
  });
});

describe('fitImageToBudget', () => {
  test('sends an image within budget byte for byte', async () => {
    const jpeg = await scene(800, 600).jpeg({ quality: 90 }).toBuffer();
    const result = await fitImageToBudget(jpeg, 'image/jpeg', X_IMAGE_UPLOAD_MAX_BYTES);
    expect(result.reencoded).toBe(false);
    expect(result.buffer).toBe(jpeg);
    expect(result.mimeType).toBe('image/jpeg');
  });

  test('re-encodes an image over budget to fit, keeping it a JPEG', async () => {
    const big = await noise(800, 800).jpeg({ quality: 100, chromaSubsampling: '4:4:4' }).toBuffer();
    const budget = Math.floor(big.length / 2);
    const result = await fitImageToBudget(big, 'image/jpeg', budget);
    expect(result.reencoded).toBe(true);
    expect(result.finalBytes).toBeLessThanOrEqual(budget);
    expect(result.buffer.length).toBe(result.finalBytes);
    expect(result.originalBytes).toBe(big.length);
    expect((await sharp(result.buffer).metadata()).format).toBe('jpeg');
  }, SLOW);

  test('a PNG over budget goes out as a JPEG', async () => {
    const png = await noise(600, 600).png().toBuffer();
    const result = await fitImageToBudget(png, 'image/png', Math.floor(png.length / 3));
    expect(result.mimeType).toBe('image/jpeg');
    expect((await sharp(result.buffer).metadata()).format).toBe('jpeg');
  });

  test('says so when nothing brings an image under budget', async () => {
    const big = await noise(600, 600).jpeg({ quality: 100 }).toBuffer();
    await expect(fitImageToBudget(big, 'image/jpeg', 1000)).rejects.toBeInstanceOf(ImageBudgetError);
  }, SLOW);
});

describe('encodePostImage', () => {
  test('encodes once at quality 95 with full colour, at most 4096 px', async () => {
    const png = await scene(5000, 2800).png().toBuffer();
    const out = await encodePostImage(png);
    const meta = await sharp(out).metadata();
    expect(meta.format).toBe('jpeg');
    expect(Math.max(meta.width!, meta.height!)).toBe(POST_IMAGE_MAX_DIMENSION);
    expect(meta.chromaSubsampling).toBe('4:4:4');
    expect(out.length).toBeLessThanOrEqual(POST_IMAGE_STORED_MAX_BYTES);
  }, SLOW);

  test('keeps a JPEG that already fits exactly as it is', async () => {
    const jpeg = await scene(1200, 800).jpeg({ quality: 90 }).toBuffer();
    expect(await encodePostImage(jpeg)).toBe(jpeg);
    expect(await encodePostImage(jpeg, { ...watermark, enabled: false })).toBe(jpeg);
  });

  test('draws the watermark in the same pass', async () => {
    const jpeg = await scene(1200, 800).jpeg({ quality: 90 }).toBuffer();
    const marked = await encodePostImage(jpeg, watermark);
    expect(marked).not.toBe(jpeg);

    const plain = await sharp(jpeg).extract({ left: 560, top: 380, width: 80, height: 40 }).raw().toBuffer();
    const centre = await sharp(marked).extract({ left: 560, top: 380, width: 80, height: 40 }).raw().toBuffer();
    const whiteish = (buf: Buffer) => {
      let count = 0;
      for (let i = 0; i < buf.length; i += 3) if (buf[i] > 240 && buf[i + 1] > 240 && buf[i + 2] > 240) count++;
      return count;
    };
    expect(whiteish(centre)).toBeGreaterThan(whiteish(plain) + 50);
    expect((await sharp(marked).metadata()).chromaSubsampling).toBe('4:4:4');
  });

  test('shrinks a large JPEG and an over-budget one rather than storing it as is', async () => {
    const huge = await scene(4600, 2600).jpeg({ quality: 90 }).toBuffer();
    const out = await encodePostImage(huge);
    expect(out).not.toBe(huge);
    const meta = await sharp(out).metadata();
    expect(Math.max(meta.width!, meta.height!)).toBe(POST_IMAGE_MAX_DIMENSION);

    const heavy = await noise(1500, 1500).jpeg({ quality: 100, chromaSubsampling: '4:4:4' }).toBuffer();
    expect(heavy.length).toBeGreaterThan(POST_IMAGE_STORED_MAX_BYTES);
    const fitted = await encodePostImage(heavy);
    expect(fitted.length).toBeLessThanOrEqual(POST_IMAGE_STORED_MAX_BYTES);
  }, SLOW);
});

describe('selectPublishKey', () => {
  const base = 'campaigns/c/posts/p/media/m';

  test('publishes the full-size stored image, not the 2048 px preview', () => {
    expect(selectPublishKey({ sourceUrl: `${base}.raw.jpg`, processedUrl: `${base}.opt.jpg` }, 'image')).toBe(`${base}.raw.jpg`);
  });

  test('publishes the processed copy when the source is an untouched original', () => {
    expect(selectPublishKey({ sourceUrl: `${base}.src.png`, processedUrl: `campaigns/c/media/m.jpg` }, 'image')).toBe('campaigns/c/media/m.jpg');
  });

  test('leaves videos and GIFs as they were', () => {
    expect(selectPublishKey({ sourceUrl: `${base}.raw.mp4`, processedUrl: `${base}.raw.mp4` }, 'video')).toBe(`${base}.raw.mp4`);
    expect(selectPublishKey({ sourceUrl: `${base}.src.gif`, processedUrl: `${base}.src.gif` }, 'gif')).toBe(`${base}.src.gif`);
  });
});

describe('PostManager media preparation', () => {
  const rawKey = 'campaigns/c/posts/p/media/m.raw.jpg';
  const optKey = 'campaigns/c/posts/p/media/m.opt.jpg';
  const row = { id: 'm', type: 'image', mimeType: 'image/jpeg', sourceUrl: rawKey, processedUrl: optKey };

  function managerWith(files: Record<string, Buffer>) {
    const storage = {
      read: vi.fn(async (key: string) => files[key]),
      getSize: vi.fn(async (key: string) => files[key]?.length),
      getPresignedUrl: vi.fn(async (key: string) => `https://storage.test/${key}`),
    };
    const manager = new PostManager({} as any, storage);
    const prepare = (media: any[], platform: string) => (manager as any).prepareMedia(media, platform);
    return { storage, prepare };
  }

  test('sends X the full-size image unchanged when it is within budget', async () => {
    const raw = await scene(1600, 900).jpeg({ quality: 95 }).toBuffer();
    const { storage, prepare } = managerWith({ [rawKey]: raw, [optKey]: Buffer.from('preview') });
    const [item] = await prepare([row], 'twitter');
    expect(storage.read).toHaveBeenCalledWith(rawKey);
    expect(item.buffer).toBe(raw);
    expect(item.mimeType).toBe('image/jpeg');
  });

  test('shrinks an image for X that is over the upload budget', async () => {
    const raw = await noise(1500, 1500).jpeg({ quality: 100, chromaSubsampling: '4:4:4' }).toBuffer();
    expect(raw.length).toBeGreaterThan(X_IMAGE_UPLOAD_MAX_BYTES);
    const { prepare } = managerWith({ [rawKey]: raw });
    const [item] = await prepare([row], 'twitter');
    expect(item.buffer.length).toBeLessThanOrEqual(X_IMAGE_UPLOAD_MAX_BYTES);
    expect(item.mimeType).toBe('image/jpeg');
  }, SLOW);

  test('gives Threads the full-size image, or the preview when the full one is too big for it', async () => {
    const { prepare } = managerWith({ [rawKey]: Buffer.alloc(1_000_000), [optKey]: Buffer.alloc(300_000) });
    const [item] = await prepare([row], 'threads');
    expect(item.publicUrl).toBe(`https://storage.test/${rawKey}`);

    const tooBig = managerWith({ [rawKey]: Buffer.alloc(THREADS_IMAGE_MAX_BYTES + 1), [optKey]: Buffer.alloc(300_000) });
    const [fallback] = await tooBig.prepare([row], 'threads');
    expect(fallback.publicUrl).toBe(`https://storage.test/${optKey}`);
  });

  test('gives Instagram framed copies, all in the first image\'s frame, and records them for removal', async () => {
    const portrait = await scene(1000, 1500).jpeg().toBuffer();
    const landscape = await scene(1600, 900).jpeg().toBuffer();
    const files: Record<string, Buffer> = {
      [rawKey]: portrait,
      'campaigns/c/posts/p/media/n.raw.jpg': landscape,
    };
    const { storage } = managerWith(files);
    const saved: Record<string, Buffer> = {};
    (storage as any).save = vi.fn(async (key: string, buffer: Buffer) => { saved[key] = buffer; });
    const manager = new PostManager({} as any, storage);
    const temporary: string[] = [];
    const items = await (manager as any).prepareMedia(
      [row, { id: 'n', type: 'image', sourceUrl: 'campaigns/c/posts/p/media/n.raw.jpg' }, { id: 'v', type: 'video', mimeType: 'video/mp4', sourceUrl: 'v.mp4', processedUrl: 'v.mp4' }],
      'instagram',
      { campaignId: 'c', postId: 'p' },
      temporary,
    );

    expect(temporary).toEqual(['campaigns/c/posts/p/media/m.instagram.jpg', 'campaigns/c/posts/p/media/n.instagram.jpg']);
    expect(items.map((item: any) => item.publicUrl)).toEqual([
      'https://storage.test/campaigns/c/posts/p/media/m.instagram.jpg',
      'https://storage.test/campaigns/c/posts/p/media/n.instagram.jpg',
      'https://storage.test/v.mp4',
    ]);
    // Both images are 4:5, the frame the first (2:3) one goes into.
    for (const key of temporary) {
      const meta = await sharp(saved[key]).metadata();
      expect(meta.width! / meta.height!).toBeCloseTo(0.8, 2);
    }
    expect(files[rawKey]).toBe(portrait);
  });
});
