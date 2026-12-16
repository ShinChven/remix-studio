import sharp from 'sharp';
import { describe, expect, test } from 'vitest';
import { carryXmpIntoUltraHdr, readHeaderSegments, readXmp, stripGainMapXmp } from '../../../server/services/ultra-hdr/xmp-carry';

const XMP = (body: string) =>
  `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${body}</rdf:RDF></x:xmpmeta>`;
const RATED = XMP('<rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmp:Rating="5"><dc:description><rdf:Alt><rdf:li xml:lang="x-default">Harbour sunset</rdf:li></rdf:Alt></dc:description></rdf:Description>');

const jpeg = (color: string, xmp?: string) => {
  let img = sharp({ create: { width: 16, height: 8, channels: 3, background: color } }).withExif({ IFD0: { Make: 'Apple' } });
  if (xmp) img = img.withXmp(xmp);
  return img.jpeg().toBuffer();
};

/**
 * An Ultra HDR file laid out the way ultrahdr_app writes one: the primary
 * JPEG with EXIF then an MPF segment in its header, and the gain map JPEG
 * appended after it.
 */
async function packaged(): Promise<{ file: Buffer; gainMap: Buffer }> {
  const primary = await jpeg('#c63');
  const gainMap = await jpeg('#777');
  const segments = readHeaderSegments(primary)!;
  const exif = segments.find((s) => s.marker === 0xe1)!;

  const mpf = Buffer.alloc(4 + 4 + 8 + 2 + 3 * 12 + 4 + 32);
  let p = 0;
  mpf.write('MPF\0', p, 'latin1'); p += 4;
  const tiff = p;
  mpf.write('II', p, 'latin1'); mpf.writeUInt16LE(42, p + 2); mpf.writeUInt32LE(8, p + 4); p += 8;
  mpf.writeUInt16LE(3, p); p += 2;
  const entriesOffset = 8 + 2 + 3 * 12 + 4;
  mpf.writeUInt16LE(0xb000, p); mpf.writeUInt16LE(7, p + 2); mpf.writeUInt32LE(4, p + 4); mpf.write('0100', p + 8, 'latin1'); p += 12;
  mpf.writeUInt16LE(0xb001, p); mpf.writeUInt16LE(4, p + 2); mpf.writeUInt32LE(1, p + 4); mpf.writeUInt32LE(2, p + 8); p += 12;
  mpf.writeUInt16LE(0xb002, p); mpf.writeUInt16LE(7, p + 2); mpf.writeUInt32LE(32, p + 4); mpf.writeUInt32LE(entriesOffset, p + 8); p += 12;
  mpf.writeUInt32LE(0, p); p += 4;
  const entries = p;

  const header = Buffer.from([0xff, 0xe2, 0, 0]);
  header.writeUInt16BE(2 + mpf.length, 2);
  const mpfSegment = Buffer.concat([header, mpf]);
  const primaryOut = Buffer.concat([primary.subarray(0, exif.end), mpfSegment, primary.subarray(exif.end)]);
  const tiffAbsolute = exif.end + 4 + tiff;
  // Entry 1: the primary image (offset 0). Entry 2: the gain map, offset from the MPF header.
  const at = (n: number) => exif.end + 4 + entries + n * 16;
  primaryOut.writeUInt32LE(0x030000, at(0)); primaryOut.writeUInt32LE(primaryOut.length, at(0) + 4); primaryOut.writeUInt32LE(0, at(0) + 8);
  primaryOut.writeUInt32LE(0, at(1)); primaryOut.writeUInt32LE(gainMap.length, at(1) + 4); primaryOut.writeUInt32LE(primaryOut.length - tiffAbsolute, at(1) + 8);
  return { file: Buffer.concat([primaryOut, gainMap]), gainMap };
}

/** The MP entries of a file: each image's size and where it starts in the file. */
function mpEntries(file: Buffer) {
  const mpf = readHeaderSegments(file)!.find((s) => s.marker === 0xe2 && s.payload.subarray(0, 4).toString('latin1') === 'MPF\0')!;
  const tiff = mpf.start + 8;
  const ifd = tiff + file.readUInt32LE(tiff + 4);
  const count = file.readUInt16LE(ifd);
  for (let n = 0; n < count; n += 1) {
    const entry = ifd + 2 + n * 12;
    if (file.readUInt16LE(entry) !== 0xb002) continue;
    const first = tiff + file.readUInt32LE(entry + 8);
    return [0, 1].map((i) => {
      const offset = file.readUInt32LE(first + i * 16 + 8);
      return { size: file.readUInt32LE(first + i * 16 + 4), start: offset === 0 ? 0 : tiff + offset };
    });
  }
  throw new Error('no MP entries');
}

describe('carryXmpIntoUltraHdr', () => {
  test('puts the photo’s XMP into the primary image and keeps the gain map reachable', async () => {
    const base = await jpeg('#c63', RATED);
    const { file, gainMap } = await packaged();
    expect(readXmp(file).packet).toBeNull();

    const out = carryXmpIntoUltraHdr(base, file);
    expect(readXmp(out).packet).toContain('xmp:Rating="5"');
    expect(readXmp(out).packet).toContain('Harbour sunset');

    const [primary, second] = mpEntries(out);
    expect(primary.size).toBe(out.length - gainMap.length);
    expect(out.subarray(primary.size - 2, primary.size).toString('hex')).toBe('ffd9');
    expect(second.start).toBe(primary.size);
    expect(out.subarray(second.start, second.start + second.size).equals(gainMap)).toBe(true);
    expect((await sharp(out).metadata()).exif?.toString('latin1')).toContain('Apple');
  });

  test('copies extended XMP segments too', async () => {
    const base = await jpeg('#c63', RATED);
    const segments = readHeaderSegments(base)!;
    const xmpEnd = segments.find((s) => s.marker === 0xe1 && s.payload.toString('latin1').startsWith('http://ns.adobe.com/xap/1.0/'))!.end;
    const signature = Buffer.from('http://ns.adobe.com/xmp/extension/\0', 'latin1');
    const body = Buffer.concat([signature, Buffer.from('0123456789ABCDEF0123456789ABCDEF', 'latin1'), Buffer.alloc(8), Buffer.from('<x:xmpmeta/>')]);
    const ext = Buffer.concat([Buffer.from([0xff, 0xe1, 0, 0]), body]);
    ext.writeUInt16BE(2 + body.length, 2);
    const withExtended = Buffer.concat([base.subarray(0, xmpEnd), ext, base.subarray(xmpEnd)]);

    const out = carryXmpIntoUltraHdr(withExtended, (await packaged()).file);
    expect(readXmp(out).extended).toHaveLength(1);
    expect(readXmp(out).extended[0].equals(ext)).toBe(true);
  });

  test('leaves the file alone when the photo has no XMP', async () => {
    const { file } = await packaged();
    expect(carryXmpIntoUltraHdr(await jpeg('#c63'), file)).toBe(file);
  });

  test('leaves the file alone when it has no MPF segment to correct', async () => {
    const plain = await jpeg('#c63');
    expect(carryXmpIntoUltraHdr(await jpeg('#c63', RATED), plain)).toBe(plain);
  });
});

describe('stripGainMapXmp', () => {
  test('drops what described an earlier gain map and keeps the rest', () => {
    const packet = XMP(
      '<rdf:Description rdf:about="" xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" hdrgm:Version="1.0" xmp:Rating="4">' +
        '<hdrgm:GainMapMax>2.3</hdrgm:GainMapMax>' +
        '<Container:Directory><rdf:Seq><rdf:li>old gain map</rdf:li></rdf:Seq></Container:Directory>' +
        '</rdf:Description>',
    );
    const stripped = stripGainMapXmp(packet);
    expect(stripped).not.toMatch(/hdrgm:Version|hdrgm:GainMapMax|Container:Directory|old gain map/);
    expect(stripped).toContain('xmp:Rating="4"');
  });
});
