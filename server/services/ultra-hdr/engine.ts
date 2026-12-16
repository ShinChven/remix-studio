import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import sharp from 'sharp';
import {
  buildGainMapMetadata,
  normalizeUltraHdrParams,
  type UltraHdrGainMapMetadata,
  type UltraHdrParams,
} from './constants';
import { carryXmpIntoUltraHdr } from './xmp-carry';

const execFileAsync = promisify(execFile);

function resolveBinary(envVar: string, candidates: string[], fallbackName: string): string {
  const fromEnv = process.env[envVar]?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return fallbackName;
}

export function getUhdrItmBin(): string {
  const cwd = process.cwd();
  return resolveBinary(
    'UHDR_ITM_BIN',
    [
      path.join(cwd, 'native/uhdr-itm/bin/uhdr_itm'),
      '/usr/local/bin/uhdr_itm',
    ],
    'uhdr_itm',
  );
}

export function getUhdrAppBin(): string {
  const cwd = process.cwd();
  return resolveBinary(
    'UHDR_APP_BIN',
    [
      path.join(cwd, 'native/uhdr-itm/bin/ultrahdr_app'),
      '/usr/local/bin/ultrahdr_app',
    ],
    'ultrahdr_app',
  );
}

function isJpegBuffer(buf: Buffer): boolean {
  return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

/**
 * Ensures an input buffer is a clean JPEG file on disk (passthrough if already JPEG;
 * converts PNG/WebP to 4:4:4 Q100 JPEG with zero chroma subsampling loss).
 */
async function writeAsJpegFile(buf: Buffer, outPath: string): Promise<void> {
  if (isJpegBuffer(buf)) {
    await fs.promises.writeFile(outPath, buf);
    return;
  }
  await sharp(buf)
    .rotate()
    .jpeg({ quality: 100, chromaSubsampling: '4:4:4' })
    .toFile(outPath);
}

export interface GeneratedGainMap {
  gainMapBuffer: Buffer;
  metadata: UltraHdrGainMapMetadata;
}

/**
 * Generates a 4:4:4 (or grayscale when sat=0) Gain Map JPEG using the streaming native C++
 * `uhdr_itm` binary (~10 MB RSS at 4K, ~57 MB at 8K), at the params' JPEG quality and at
 * 1/gainMapScale of the image's size (full size and Q100 by default).
 */
export async function generateGainMapFromBuffer(
  imageBuffer: Buffer,
  rawParams: Partial<UltraHdrParams>,
): Promise<GeneratedGainMap> {
  const params = normalizeUltraHdrParams(rawParams);
  const metadata = buildGainMapMetadata(params);
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'uhdr-itm-'));
  const inJpg = path.join(tmpDir, 'in.jpg');
  const gmJpg = path.join(tmpDir, 'gm.jpg');

  try {
    await writeAsJpegFile(imageBuffer, inJpg);
    const bin = getUhdrItmBin();
    await execFileAsync(
      bin,
      [
        inJpg,
        gmJpg,
        '--stops', String(params.stops),
        '--knee', String(params.knee),
        '--curve', String(params.curve),
        '--sat', String(params.sat),
        '--gm-quality', String(params.gainMapQuality),
        '--gm-scale', String(params.gainMapScale),
      ],
      { timeout: 120_000 },
    );
    const gainMapBuffer = await fs.promises.readFile(gmJpg);
    return { gainMapBuffer, metadata };
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Packages a base image + precomputed Gain Map + metadata into a standard
 * Google Ultra HDR JPEG (ISO 21496-1 / MPF) using `ultrahdr_app` Scenario 4 (~15ms).
 * The base's EXIF, colour profile and XMP all carry over.
 */
export async function packageUltraHdrBuffer(
  baseImageBuffer: Buffer,
  gainMapBuffer: Buffer,
  metadata: UltraHdrGainMapMetadata,
): Promise<Buffer> {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'uhdr-pkg-'));
  const baseJpg = path.join(tmpDir, 'base.jpg');
  const gmJpg = path.join(tmpDir, 'gm.jpg');
  const cfgPath = path.join(tmpDir, 'meta.cfg');
  const outJpg = path.join(tmpDir, 'out.jpg');

  try {
    await writeAsJpegFile(baseImageBuffer, baseJpg);
    await fs.promises.writeFile(gmJpg, gainMapBuffer);

    const cfgLines = metadata.channels === 3
      ? [
          `--maxContentBoost ${metadata.maxContentBoost} ${metadata.maxContentBoost} ${metadata.maxContentBoost}`,
          '--minContentBoost 1 1 1',
          '--gamma 1 1 1',
          '--offsetSdr 0 0 0',
          '--offsetHdr 0 0 0',
          '--hdrCapacityMin 1',
          `--hdrCapacityMax ${metadata.hdrCapacityMax}`,
          '--useBaseColorSpace 1',
        ]
      : [
          `--maxContentBoost ${metadata.maxContentBoost}`,
          '--minContentBoost 1',
          '--gamma 1',
          '--offsetSdr 0',
          '--offsetHdr 0',
          '--hdrCapacityMin 1',
          `--hdrCapacityMax ${metadata.hdrCapacityMax}`,
          '--useBaseColorSpace 1',
        ];
    await fs.promises.writeFile(cfgPath, `${cfgLines.join('\n')}\n`, 'utf8');

    const bin = getUhdrAppBin();
    await execFileAsync(
      bin,
      ['-m', '0', '-i', baseJpg, '-g', gmJpg, '-f', cfgPath, '-z', outJpg],
      { timeout: 60_000 },
    );
    // ultrahdr_app keeps EXIF and the colour profile but not the photo's XMP.
    return carryXmpIntoUltraHdr(baseImageBuffer, await fs.promises.readFile(outJpg));
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export interface ImageLuminanceStats {
  width: number;
  height: number;
  p50: number;
  p90: number;
  p99: number;
  pctAbove055: number;
  pctAbove062: number;
}

/**
 * Computes fast sRGB max-channel brightness percentiles and prepares a ≤1024px JPEG
 * preview buffer for multimodal AI visual inspection.
 */
export async function prepareVisualInspectionImage(
  imageBuffer: Buffer,
): Promise<{ dataUri: string; base64: string; mimeType: 'image/jpeg'; stats: ImageLuminanceStats }> {
  const meta = await sharp(imageBuffer).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;

  // Compact ≤1024px JPEG (~80-150KB) for LLM visual reasoning
  const previewBuf = await sharp(imageBuffer)
    .rotate()
    .resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 82 })
    .toBuffer();

  // Tiny ≤256px raw RGB sample for fast brightness histogram
  const { data } = await sharp(previewBuf)
    .resize({ width: 256, height: 256, fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const hist = new Uint32Array(256);
  const pixelCount = Math.floor(data.length / 3);
  let above055 = 0;
  let above062 = 0;
  const t055 = Math.round(0.55 * 255);
  const t062 = Math.round(0.62 * 255);

  for (let i = 0; i < data.length; i += 3) {
    const mx = Math.max(data[i], data[i + 1], data[i + 2]);
    hist[mx]++;
    if (mx >= t055) above055++;
    if (mx >= t062) above062++;
  }

  const percentile = (p: number): number => {
    if (pixelCount === 0) return 0;
    const target = Math.floor(pixelCount * p);
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= target) return Number((v / 255).toFixed(3));
    }
    return 1;
  };

  const base64 = previewBuf.toString('base64');
  return {
    dataUri: `data:image/jpeg;base64,${base64}`,
    base64,
    mimeType: 'image/jpeg',
    stats: {
      width,
      height,
      p50: percentile(0.5),
      p90: percentile(0.9),
      p99: percentile(0.99),
      pctAbove055: pixelCount ? Number(((above055 / pixelCount) * 100).toFixed(1)) : 0,
      pctAbove062: pixelCount ? Number(((above062 / pixelCount) * 100).toFixed(1)) : 0,
    },
  };
}
