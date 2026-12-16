/**
 * Carries a photo's own XMP (ratings, titles, descriptions, keywords, editing
 * history) into the Ultra HDR JPEG made from it.
 *
 * `ultrahdr_app` keeps the base image's EXIF and ICC profile but writes the
 * primary image without the base's XMP. This puts it back: the base's XMP
 * packet, and any extended XMP segments, are inserted into the primary image's
 * header ahead of its MPF segment, and the MPF entry that records the primary
 * image's size is grown by the bytes added. MPF offsets of the later images
 * count from the MPF header, which moves with them, so they stay right.
 *
 * Anything in the base's XMP that described a gain map of its own (the
 * `hdrgm` namespace and a GContainer directory) is dropped first: the file now
 * carries a different gain map. When the file's structure is not what this
 * expects, the packaged file is returned unchanged.
 */

const XMP_SIGNATURE = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1');
const XMP_EXTENSION_SIGNATURE = Buffer.from('http://ns.adobe.com/xmp/extension/\0', 'latin1');
const MPF_SIGNATURE = Buffer.from('MPF\0', 'latin1');
const MAX_SEGMENT_PAYLOAD = 0xffff - 2;

interface Segment {
  marker: number;
  /** Offset of the 0xFF that starts the segment. */
  start: number;
  /** Offset just past the segment. */
  end: number;
  /** The bytes after the length field. */
  payload: Buffer;
}

/** The marker segments of a JPEG's header, from SOI up to its first SOS. Null when it is not a JPEG. */
export function readHeaderSegments(jpeg: Buffer): Segment[] | null {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
  const segments: Segment[] = [];
  let i = 2;
  while (i + 4 <= jpeg.length) {
    if (jpeg[i] !== 0xff) return null;
    const marker = jpeg[i + 1];
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return segments;
    const length = jpeg.readUInt16BE(i + 2);
    if (length < 2 || i + 2 + length > jpeg.length) return null;
    segments.push({ marker, start: i, end: i + 2 + length, payload: jpeg.subarray(i + 4, i + 2 + length) });
    i += 2 + length;
  }
  return null;
}

const startsWith = (payload: Buffer, signature: Buffer) =>
  payload.length >= signature.length && payload.subarray(0, signature.length).equals(signature);

/** The base image's XMP: its main packet and its extended XMP segments, whole. */
export function readXmp(jpeg: Buffer): { packet: string | null; extended: Buffer[] } {
  const segments = readHeaderSegments(jpeg) ?? [];
  let packet: string | null = null;
  const extended: Buffer[] = [];
  for (const segment of segments) {
    if (segment.marker !== 0xe1) continue;
    if (packet === null && startsWith(segment.payload, XMP_SIGNATURE)) {
      packet = segment.payload.subarray(XMP_SIGNATURE.length).toString('utf8');
    } else if (startsWith(segment.payload, XMP_EXTENSION_SIGNATURE)) {
      extended.push(jpeg.subarray(segment.start, segment.end));
    }
  }
  return { packet, extended };
}

/**
 * Removes what described the photo's previous gain map: `hdrgm:` attributes
 * and elements, and a GContainer `Container:Directory`.
 */
export function stripGainMapXmp(packet: string): string {
  return packet
    .replace(/<Container:Directory\b[\s\S]*?<\/Container:Directory>/g, '')
    .replace(/<hdrgm:(\w+)\b[^>]*\/>/g, '')
    .replace(/<hdrgm:(\w+)\b[^>]*>[\s\S]*?<\/hdrgm:\1>/g, '')
    .replace(/\s+hdrgm:\w+="[^"]*"/g, '')
    .replace(/\s+hdrgm:\w+='[^']*'/g, '');
}

function app1(signature: Buffer, body: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header[0] = 0xff;
  header[1] = 0xe1;
  header.writeUInt16BE(2 + signature.length + body.length, 2);
  return Buffer.concat([header, signature, body]);
}

/** Grows the primary image's size in an MPF segment's first MP entry, in place. False when it cannot. */
function growMpfPrimarySize(jpeg: Buffer, mpf: Segment, delta: number): boolean {
  const tiff = mpf.start + 4 + MPF_SIGNATURE.length;
  const order = jpeg.toString('latin1', tiff, tiff + 2);
  if (order !== 'II' && order !== 'MM') return false;
  const le = order === 'II';
  const u16 = (at: number) => (le ? jpeg.readUInt16LE(at) : jpeg.readUInt16BE(at));
  const u32 = (at: number) => (le ? jpeg.readUInt32LE(at) : jpeg.readUInt32BE(at));
  const w32 = (at: number, value: number) => (le ? jpeg.writeUInt32LE(value, at) : jpeg.writeUInt32BE(value, at));

  const ifd = tiff + u32(tiff + 4);
  if (ifd + 2 > mpf.end) return false;
  const count = u16(ifd);
  for (let n = 0; n < count; n += 1) {
    const entry = ifd + 2 + n * 12;
    if (entry + 12 > mpf.end) return false;
    if (u16(entry) !== 0xb002) continue; // MPEntry
    const first = tiff + u32(entry + 8);
    if (first + 16 > mpf.end) return false;
    // The primary image's entry: attribute, size, offset 0.
    if (u32(first + 8) !== 0) return false;
    w32(first + 4, u32(first + 4) + delta);
    return true;
  }
  return false;
}

/** The Ultra HDR JPEG `packaged`, with the XMP of `base` (the image it was made from) put back. */
export function carryXmpIntoUltraHdr(base: Buffer, packaged: Buffer): Buffer {
  const { packet, extended } = readXmp(base);
  if (!packet && extended.length === 0) return packaged;

  const segments = readHeaderSegments(packaged);
  if (!segments) return packaged;
  // A packager that writes its own XMP would need the two merged; leave such a file alone.
  if (segments.some((s) => s.marker === 0xe1 && startsWith(s.payload, XMP_SIGNATURE))) return packaged;
  const mpf = segments.find((s) => s.marker === 0xe2 && startsWith(s.payload, MPF_SIGNATURE));
  if (!mpf) return packaged;

  const parts: Buffer[] = [];
  if (packet) {
    const body = Buffer.from(stripGainMapXmp(packet), 'utf8');
    if (XMP_SIGNATURE.length + body.length > MAX_SEGMENT_PAYLOAD) return packaged;
    parts.push(app1(XMP_SIGNATURE, body));
  }
  parts.push(...extended);
  const added = Buffer.concat(parts);

  // After SOI and any APP0/APP1 (JFIF, EXIF) that open the header, before everything else.
  let insertAt = 2;
  for (const segment of segments) {
    if (segment.marker !== 0xe0 && segment.marker !== 0xe1) break;
    insertAt = segment.end;
  }
  if (insertAt > mpf.start) return packaged;

  const out = Buffer.concat([packaged.subarray(0, insertAt), added, packaged.subarray(insertAt)]);
  const movedMpf: Segment = { ...mpf, start: mpf.start + added.length, end: mpf.end + added.length };
  if (!growMpfPrimarySize(out, movedMpf, added.length)) return packaged;
  return out;
}
