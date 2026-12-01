import { Readable } from 'node:stream';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { decrypt, encrypt } from '../../../server/utils/crypto';
import { mapWithConcurrency } from '../../../server/utils/concurrency';
import {
  checkRateLimit,
  getClientAddress,
  isKnownClientAddress,
  pruneRateLimits,
  resetRateLimit,
} from '../../../server/utils/rate-limiter';
import { normalizeWorkflowForStorage, stripToKey } from '../../../server/utils/storage-keys';
import { chunkReadable, toFetchBody } from '../../../server/utils/stream-chunks';
import { assertSafeProviderApiUrl, assertSafeReferenceImageUrl } from '../../../server/utils/url-safety';

describe('provider key encryption', () => {
  test('round-trips, and the ciphertext hides the key', () => {
    const secret = 'sk-test-1234567890';
    const sealed = encrypt(secret);
    expect(sealed).not.toContain(secret);
    expect(decrypt(sealed)).toBe(secret);
  });

  test('encrypting twice gives different ciphertexts (random IV)', () => {
    expect(encrypt('same')).not.toBe(encrypt('same'));
  });

  test('a tampered ciphertext fails to decrypt', () => {
    const sealed = Buffer.from(encrypt('value'), 'base64');
    sealed[sealed.length - 1] ^= 0xff;
    expect(() => decrypt(sealed.toString('base64'))).toThrow();
  });

  test('a missing or malformed key is refused', () => {
    const original = process.env.PROVIDER_ENCRYPTION_KEY;
    try {
      process.env.PROVIDER_ENCRYPTION_KEY = 'short';
      expect(() => encrypt('x')).toThrow(/64-char hex/);
    } finally {
      process.env.PROVIDER_ENCRYPTION_KEY = original;
    }
  });
});

describe('rate limiter', () => {
  afterEach(() => vi.useRealTimers());

  test('allows up to the limit in a window, then blocks', () => {
    const key = { bucket: 'unit-limit', keyParts: ['1.2.3.4', 'A@Example.test'] };
    for (let i = 0; i < 3; i++) expect(checkRateLimit({ ...key, maxAttempts: 3, windowMs: 1000 })).toBe(true);
    expect(checkRateLimit({ ...key, maxAttempts: 3, windowMs: 1000 })).toBe(false);
    // Keys are case-insensitive, so changing the case of an email does not reset the count.
    expect(checkRateLimit({ bucket: 'unit-limit', keyParts: ['1.2.3.4', 'a@example.test'], maxAttempts: 3, windowMs: 1000 })).toBe(false);
  });

  test('a new window starts after the old one ends', () => {
    vi.useFakeTimers();
    const options = { bucket: 'unit-window', keyParts: ['k'], maxAttempts: 1, windowMs: 1000 };
    expect(checkRateLimit(options)).toBe(true);
    expect(checkRateLimit(options)).toBe(false);
    vi.advanceTimersByTime(1001);
    expect(checkRateLimit(options)).toBe(true);
  });

  test('reset clears the count, and prune drops ended windows', () => {
    const options = { bucket: 'unit-reset', keyParts: ['k'], maxAttempts: 1, windowMs: 1000 };
    checkRateLimit(options);
    expect(checkRateLimit(options)).toBe(false);
    resetRateLimit(options);
    expect(checkRateLimit(options)).toBe(true);
    pruneRateLimits(Date.now() + 5000);
    expect(checkRateLimit(options)).toBe(true);
  });
});

describe('client address behind proxies', () => {
  const original = process.env.TRUST_PROXY;
  afterEach(() => { process.env.TRUST_PROXY = original; });
  const req = (headers: Record<string, string>) => new Request('http://app.test/', { headers });

  test('with no trusted proxy, forwarded headers are ignored', () => {
    delete process.env.TRUST_PROXY;
    expect(getClientAddress(req({ 'x-forwarded-for': '9.9.9.9' }))).toBe('direct');
    expect(isKnownClientAddress('direct')).toBe(false);
  });

  test('with one proxy, the last entry is used and spoofed earlier entries are not', () => {
    process.env.TRUST_PROXY = 'true';
    expect(getClientAddress(req({ 'x-forwarded-for': '6.6.6.6, 1.2.3.4' }))).toBe('1.2.3.4');
  });

  test('with two proxies, the second entry from the end is the client', () => {
    process.env.TRUST_PROXY = '2';
    expect(getClientAddress(req({ 'x-forwarded-for': '6.6.6.6, 1.2.3.4, 10.0.0.1' }))).toBe('1.2.3.4');
  });

  test('falls back to X-Real-IP, then to a placeholder', () => {
    process.env.TRUST_PROXY = '1';
    expect(getClientAddress(req({ 'x-real-ip': '5.5.5.5' }))).toBe('5.5.5.5');
    expect(getClientAddress(req({}))).toBe('proxied-unknown');
  });
});

describe('URL safety', () => {
  test('provider URLs must be HTTP(S) without credentials', () => {
    expect(assertSafeProviderApiUrl('OpenAI', undefined)).toBeUndefined();
    expect(assertSafeProviderApiUrl('OpenAI', 'http://127.0.0.1:3199/v1')).toBe('http://127.0.0.1:3199/v1');
    expect(() => assertSafeProviderApiUrl('OpenAI', 'file:///etc/passwd')).toThrow(/HTTP or HTTPS/);
    expect(() => assertSafeProviderApiUrl('OpenAI', 'https://user:pass@api.example.test')).toThrow(/credentials/);
    expect(() => assertSafeProviderApiUrl('OpenAI', 'not a url')).toThrow(/invalid URL/);
  });

  test('reference image URLs must be HTTP(S)', async () => {
    await expect(assertSafeReferenceImageUrl('https://cdn.example.test/a.png')).resolves.toBeUndefined();
    await expect(assertSafeReferenceImageUrl('data:image/png;base64,AAAA')).rejects.toThrow();
  });
});

describe('mapWithConcurrency', () => {
  test('keeps order and never exceeds the limit', async () => {
    let inFlight = 0;
    let peak = 0;
    const results = await mapWithConcurrency([5, 1, 4, 2, 3], 2, async (n) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, n));
      inFlight--;
      return n * 10;
    });
    expect(results).toEqual([50, 10, 40, 20, 30]);
    expect(peak).toBe(2);
  });

  test('handles an empty list', async () => {
    expect(await mapWithConcurrency([], 4, async () => 1)).toEqual([]);
  });
});

describe('storage keys', () => {
  test('strips path-style and virtual-hosted presigned URLs to the key', () => {
    expect(stripToKey('http://localhost:9000/bucket/users/u1/a%20b.png?X-Amz-Signature=x', 'bucket')).toBe('users/u1/a b.png');
    expect(stripToKey('https://bucket.s3.amazonaws.com/users/u1/a.png?sig=1', 'bucket')).toBe('users/u1/a.png');
  });

  test('leaves keys and foreign URLs untouched', () => {
    expect(stripToKey('users/u1/a.png', 'bucket')).toBe('users/u1/a.png');
    expect(stripToKey('https://cdn.example.test/a.png', 'bucket')).toBe('https://cdn.example.test/a.png');
    expect(stripToKey(undefined, 'bucket')).toBeUndefined();
  });

  test('normalizes media items in a workflow and leaves text alone', () => {
    const workflow = normalizeWorkflowForStorage([
      { id: '1', type: 'image', value: 'http://localhost:9000/b/k.png', thumbnailUrl: 'http://localhost:9000/b/t.png' },
      { id: '2', type: 'text', value: 'http://localhost:9000/b/not-a-key' },
    ] as any, 'b');
    expect(workflow[0]).toMatchObject({ value: 'k.png', thumbnailUrl: 't.png' });
    expect(workflow[1].value).toBe('http://localhost:9000/b/not-a-key');
  });
});

describe('stream chunking', () => {
  test('re-chunks into fixed sizes with a shorter tail', async () => {
    const source = Readable.from([Buffer.from('abc'), Buffer.from('defgh'), 'ij']);
    const chunks: string[] = [];
    for await (const chunk of chunkReadable(source, 4)) chunks.push(chunk.toString());
    expect(chunks).toEqual(['abcd', 'efgh', 'ij']);
  });

  test('toFetchBody keeps exactly the bytes of a Buffer slice', () => {
    const slice = Buffer.from('xxhelloxx').subarray(2, 7);
    expect(Buffer.from(toFetchBody(slice)).toString()).toBe('hello');
  });
});
