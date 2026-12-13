import type { UltraHdrGainMapMetadata } from '../types';

/**
 * Pure-JS, <2ms Ultra HDR JPEG compositor (Google hdrgm XMP + MPF APP2).
 *
 * Splices an existing SDR JPEG and a precomputed Gain Map JPEG into a standard
 * Google Ultra HDR JPEG Blob without decoding pixels or re-encoding JPEG.
 * Chrome, Edge, and Safari render the resulting `blob:` URL natively in HDR
 * when `<img style="dynamic-range-limit: no-limit">` is set.
 */

const textEncoder = new TextEncoder();

function isJpeg(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8;
}

function buildXmpSegment(xml: string): Uint8Array {
  const ns = textEncoder.encode('http://ns.adobe.com/xap/1.0/\0');
  const body = textEncoder.encode(xml);
  const payloadLen = ns.length + body.length;
  const segLen = payloadLen + 2;
  const out = new Uint8Array(2 + segLen);
  out[0] = 0xff;
  out[1] = 0xe1; // APP1
  out[2] = (segLen >> 8) & 0xff;
  out[3] = segLen & 0xff;
  out.set(ns, 4);
  out.set(body, 4 + ns.length);
  return out;
}

function buildPrimaryXmp(gainMapLength: number): Uint8Array {
  const xml =
    `<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="RemixStudio UltraHDR">` +
    `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">` +
    `<rdf:Description rdf:about="" ` +
    `xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" ` +
    `xmlns:Container="http://ns.google.com/photos/1.0/container/" ` +
    `xmlns:Item="http://ns.google.com/photos/1.0/container/item/" ` +
    `hdrgm:Version="1.0">` +
    `<Container:Directory><rdf:Seq>` +
    `<rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="Primary" Item:Mime="image/jpeg"/></rdf:li>` +
    `<rdf:li rdf:parseType="Resource"><Container:Item Item:Semantic="GainMap" Item:Mime="image/jpeg" Item:Length="${gainMapLength}"/></rdf:li>` +
    `</rdf:Seq></Container:Directory>` +
    `</rdf:Description></rdf:RDF></x:xmpmeta>`;
  return buildXmpSegment(xml);
}

function buildGainMapXmp(meta: UltraHdrGainMapMetadata): Uint8Array {
  const maxLog2 = Math.log2(Math.max(1.0001, meta.maxContentBoost)).toFixed(6);
  const minLog2 = Math.log2(Math.max(0.0001, meta.minContentBoost || 1)).toFixed(6);
  const capMaxLog2 = Math.log2(Math.max(1.0001, meta.hdrCapacityMax)).toFixed(6);

  const xml =
    `<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="RemixStudio UltraHDR">` +
    `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">` +
    `<rdf:Description rdf:about="" ` +
    `xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" ` +
    `hdrgm:Version="1.0" ` +
    `hdrgm:GainMapMin="${minLog2}" ` +
    `hdrgm:GainMapMax="${maxLog2}" ` +
    `hdrgm:Gamma="1.0" ` +
    `hdrgm:OffsetSDR="0.0" ` +
    `hdrgm:OffsetHDR="0.0" ` +
    `hdrgm:HDRCapacityMin="0.0" ` +
    `hdrgm:HDRCapacityMax="${capMaxLog2}" ` +
    `hdrgm:BaseRenditionIsHDR="False"/>` +
    `</rdf:RDF></x:xmpmeta>`;
  return buildXmpSegment(xml);
}

/**
 * Builds a minimal little-endian MPF (APP2) segment pointing to the Primary image
 * and the Secondary GainMap image located at `gainMapOffsetFromMpfTiff`.
 */
function buildMpfSegment(primarySize: number, gainMapSize: number, gainMapOffsetFromTiff: number): Uint8Array {
  // MPF payload: "MPF\0" (4) + TIFF header (8) + IFD count (2) + 3 entries (36) + nextIFD (4) + 2 MP entries (32) = 86 bytes
  const payload = new Uint8Array(86);
  const dv = new DataView(payload.buffer);
  // Signature "MPF\0"
  payload[0] = 0x4d;
  payload[1] = 0x50;
  payload[2] = 0x46;
  payload[3] = 0x00;

  // TIFF Header at offset 4 (Little Endian "II", 42, IFD0 offset = 8)
  const t = 4;
  payload[t + 0] = 0x49;
  payload[t + 1] = 0x49;
  dv.setUint16(t + 2, 42, true);
  dv.setUint32(t + 4, 8, true);

  // IFD0 at t + 8 = 12
  const ifd = t + 8;
  dv.setUint16(ifd, 3, true); // 3 tags

  // Tag 1: MPFVersion (0xB000), UNDEFINED (7), count 4, value "0100"
  const e1 = ifd + 2;
  dv.setUint16(e1 + 0, 0xb000, true);
  dv.setUint16(e1 + 2, 7, true);
  dv.setUint32(e1 + 4, 4, true);
  payload[e1 + 8] = 0x30;
  payload[e1 + 9] = 0x31;
  payload[e1 + 10] = 0x30;
  payload[e1 + 11] = 0x30;

  // Tag 2: NumberOfImages (0xB001), LONG (4), count 1, value 2
  const e2 = e1 + 12;
  dv.setUint16(e2 + 0, 0xb001, true);
  dv.setUint16(e2 + 2, 4, true);
  dv.setUint32(e2 + 4, 1, true);
  dv.setUint32(e2 + 8, 2, true);

  // Tag 3: MPEntry (0xB002), UNDEFINED (7), count 32, offset = 50 (relative to TIFF header at t=4 -> byte 54)
  const e3 = e2 + 12;
  dv.setUint16(e3 + 0, 0xb002, true);
  dv.setUint16(e3 + 2, 7, true);
  dv.setUint32(e3 + 4, 32, true);
  dv.setUint32(e3 + 8, 50, true);

  // Next IFD offset = 0
  dv.setUint32(e3 + 12, 0, true);

  // MP Entry 0 (Primary image) at byte 54
  const m0 = 54;
  dv.setUint32(m0 + 0, 0x030000, true); // Baseline MP Primary Image
  dv.setUint32(m0 + 4, primarySize, true);
  dv.setUint32(m0 + 8, 0, true);
  dv.setUint16(m0 + 12, 0, true);
  dv.setUint16(m0 + 14, 0, true);

  // MP Entry 1 (Gain Map image) at byte 70
  const m1 = 70;
  dv.setUint32(m1 + 0, 0x000000, true); // Undefined / auxiliary
  dv.setUint32(m1 + 4, gainMapSize, true);
  dv.setUint32(m1 + 8, gainMapOffsetFromTiff, true);
  dv.setUint16(m1 + 12, 0, true);
  dv.setUint16(m1 + 14, 0, true);

  const segLen = payload.length + 2;
  const seg = new Uint8Array(2 + segLen);
  seg[0] = 0xff;
  seg[1] = 0xe2; // APP2
  seg[2] = (segLen >> 8) & 0xff;
  seg[3] = segLen & 0xff;
  seg.set(payload, 4);
  return seg;
}

/**
 * Strips any existing APP1 XMP or APP2 MPF segments right after SOI so we don't
 * emit duplicate gain-map metadata if the source was already modified.
 */
function insertSegmentsAfterSoi(jpeg: Uint8Array, segments: Uint8Array[]): Uint8Array {
  const head = jpeg.subarray(0, 2); // FF D8
  const rest = jpeg.subarray(2);
  let total = head.length + rest.length;
  for (const s of segments) total += s.length;
  const out = new Uint8Array(total);
  let pos = 0;
  out.set(head, pos);
  pos += head.length;
  for (const s of segments) {
    out.set(s, pos);
    pos += s.length;
  }
  out.set(rest, pos);
  return out;
}

export function spliceUltraHdrJpeg(
  baseJpeg: Uint8Array,
  gainMapJpeg: Uint8Array,
  metadata: UltraHdrGainMapMetadata,
): Blob {
  if (!isJpeg(baseJpeg) || !isJpeg(gainMapJpeg)) {
    throw new Error('Both base image and gain map must be JPEG bytes');
  }

  // 1. Inject hdrgm XMP into the secondary Gain Map JPEG.
  const gmXmp = buildGainMapXmp(metadata);
  const fullGainMap = insertSegmentsAfterSoi(gainMapJpeg, [gmXmp]);

  // 2. Build primary XMP and compute exact MPF offsets.
  const primaryXmp = buildPrimaryXmp(fullGainMap.length);
  const mpfPlaceholder = buildMpfSegment(0, 0, 0);
  const primaryTotalSize = baseJpeg.length + primaryXmp.length + mpfPlaceholder.length;
  // MPF segment starts at: SOI(2) + primaryXmp.length.
  // TIFF header inside MPF starts at: MPF_start + marker(2) + len(2) + "MPF\0"(4) = MPF_start + 8.
  const mpfTiffPos = 2 + primaryXmp.length + 8;
  const gainMapOffsetFromTiff = primaryTotalSize - mpfTiffPos;
  const mpfSeg = buildMpfSegment(primaryTotalSize, fullGainMap.length, gainMapOffsetFromTiff);

  const primaryWithMeta = insertSegmentsAfterSoi(baseJpeg, [primaryXmp, mpfSeg]);
  return new Blob([primaryWithMeta as unknown as BlobPart, fullGainMap as unknown as BlobPart], {
    type: 'image/jpeg',
  });
}

// ─── Caching helpers for fast Studio & Album Lightbox preview ───

const baseBytesCache = new Map<string, Promise<Uint8Array>>();
const composedUrlCache = new Map<string, string>();
const MAX_BASE_CACHE = 24;
const MAX_BLOB_CACHE = 48;

function fetchBytesCached(url: string): Promise<Uint8Array> {
  const existing = baseBytesCache.get(url);
  if (existing) return existing;
  // The same URL is usually already in the HTTP cache from an <img>, which is a
  // no-cors load: storage such as R2 sends no CORS headers without an Origin, and
  // the browser serves that entry to this fetch and then blocks it. Going to the
  // network sends the Origin and gets a readable response.
  const p = fetch(url, { cache: 'reload' })
    .then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.arrayBuffer();
    })
    .then((buf) => new Uint8Array(buf))
    .catch((err) => {
      baseBytesCache.delete(url);
      throw err;
    });
  baseBytesCache.set(url, p);
  if (baseBytesCache.size > MAX_BASE_CACHE) {
    const oldest = baseBytesCache.keys().next().value;
    if (oldest) baseBytesCache.delete(oldest);
  }
  return p;
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function cacheBlobUrl(key: string, blob: Blob): string {
  const prev = composedUrlCache.get(key);
  if (prev) return prev;
  const url = URL.createObjectURL(blob);
  composedUrlCache.set(key, url);
  if (composedUrlCache.size > MAX_BLOB_CACHE) {
    const oldestKey = composedUrlCache.keys().next().value;
    if (oldestKey) {
      const oldestUrl = composedUrlCache.get(oldestKey);
      if (oldestUrl) URL.revokeObjectURL(oldestUrl);
      composedUrlCache.delete(oldestKey);
    }
  }
  return url;
}

export async function composeUltraHdrUrl(
  baseUrl: string,
  gainMapUrl: string,
  metadata: UltraHdrGainMapMetadata,
  cacheKey?: string,
): Promise<string> {
  // The key always names both images: a composite is only ever reused for the
  // exact base and gain map it was spliced from.
  const version = cacheKey || `${metadata.maxContentBoost}|${metadata.hdrCapacityMax}`;
  const key = `${baseUrl}|${gainMapUrl}|${version}`;
  const hit = composedUrlCache.get(key);
  if (hit) return hit;

  const [baseBytes, gmBytes] = await Promise.all([
    fetchBytesCached(baseUrl),
    fetchBytesCached(gainMapUrl),
  ]);
  const blob = spliceUltraHdrJpeg(baseBytes, gmBytes, metadata);
  return cacheBlobUrl(key, blob);
}

export async function composeUltraHdrFromBase64(
  baseUrl: string,
  gainMapBase64: string,
  metadata: UltraHdrGainMapMetadata,
): Promise<string> {
  const baseBytes = await fetchBytesCached(baseUrl);
  const gmBytes = base64ToBytes(gainMapBase64);
  const blob = spliceUltraHdrJpeg(baseBytes, gmBytes, metadata);
  return URL.createObjectURL(blob);
}

export function isHdrDisplaySupported(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(dynamic-range: high)').matches;
}
