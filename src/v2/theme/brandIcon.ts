import { argbFromHex, Hct, hexFromArgb } from '@material/material-color-utilities';
import { createTonalPalettes, isHexColor, type SchemeVariant } from '../../m3';

/**
 * The Remix Studio mark: a four-point spark with a two-color glitch offset, on no background.
 * Its colors come from the theme seed so the favicon and logo follow the primary color.
 */

/** The three colors of the mark. */
export interface BrandColors {
  /** Dark background for home-screen icons, which platforms need opaque. */
  tile: string;
  /** Gradient start, the left glitch layer and the larger dot: the primary hue turned one way. */
  from: string;
  /** Gradient end, the right glitch layer and the smaller dot: the primary hue turned the other way. */
  to: string;
}

/** Colors of the static `/favicon.svg`, which matches the default seed. */
export const DEFAULT_BRAND_COLORS: BrandColors = {
  tile: '#16152a',
  from: '#00b9e9',
  to: '#ff7ecf',
};

/** Below this chroma a palette counts as gray (monochrome scheme): the mark stays gray too. */
const GRAY_CHROMA = 6;

function keyOf(hex: string): { hue: number; chroma: number } {
  const hct = Hct.fromInt(argbFromHex(hex));
  return { hue: hct.hue, chroma: hct.chroma };
}

/** How far each end of the gradient turns from the primary hue, for the glitch split. */
const HUE_SPREAD = 60;

/**
 * Derives the mark's colors from the theme: the gradient runs across the primary hue, from one
 * side of it to the other (indigo gives the original cyan-to-pink), with a dark background of the same hue for home-screen icons.
 * The chroma is raised so the spark keeps its punch with muted scheme variants, except where the
 * scheme is gray.
 */
export function brandColors(seed: string, variant: SchemeVariant = 'tonal-spot'): BrandColors {
  if (!isHexColor(seed)) return DEFAULT_BRAND_COLORS;
  const { hue, chroma } = keyOf(createTonalPalettes({ seed, variant }).primary[50]!);
  const vivid = chroma < GRAY_CHROMA ? chroma : Math.max(chroma, 72);
  const at = (turn: number) => hexFromArgb(Hct.from((hue + turn + 360) % 360, vivid, 70).toInt());
  return {
    tile: hexFromArgb(Hct.from(hue, Math.min(chroma, 18), 8).toInt()),
    from: at(-HUE_SPREAD),
    to: at(HUE_SPREAD),
  };
}

/** Options for `brandIconSvg`. */
export interface BrandIconOptions {
  /** Keeps the gradient id unique when several marks are inlined in one document. */
  id?: string;
  /**
   * Fills the square with the dark background, for home-screen icons: the platform cuts its own
   * shape and needs an opaque image. Without it the spark stands alone and fills the square.
   */
  background?: boolean;
}

/** The mark as a standalone SVG document. */
export function brandIconSvg({ tile, from, to }: BrandColors, { id = 'rs-spark', background = false }: BrandIconOptions = {}): string {
  const spark = (r: number, w: number) => `M0 -${r} L${w} 0 L0 ${r} L-${w} 0 Z`;
  const bar = (r: number, w: number) => `M-${r} 0 L0 -${w} L${r} 0 L0 ${w} Z`;
  // On a background the spark stays inside the safe zone of maskable icons; alone it fills the square.
  const scale = background ? 1 : 1.5;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256" fill="none">` +
    `<defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/>` +
    `</linearGradient></defs>` +
    (background ? `<rect width="256" height="256" fill="${tile}"/>` : '') +
    `<g transform="translate(128 128) scale(${scale})">` +
    `<path d="${spark(70, 10)}" fill="${from}" opacity="0.5" transform="translate(-4 0)"/>` +
    `<path d="${spark(70, 10)}" fill="${to}" opacity="0.5" transform="translate(4 0)"/>` +
    `<path d="${spark(80, 12)}" fill="url(#${id})"/>` +
    `<path d="${bar(80, 12)}" fill="url(#${id})"/>` +
    `<circle cx="50" cy="-50" r="3" fill="${from}"/>` +
    `<circle cx="-40" cy="60" r="2" fill="${to}"/>` +
    `</g></svg>`
  );
}

/** A data URL for an SVG string. */
export function svgDataUrl(svg: string): string {
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/** Also read by the inline script in index.html, which applies the icon before the app loads. */
export const BRAND_ICON_STORAGE_KEY = 'remix:brand-icon';

/** What is cached for the inline script: the SVG and PNG data URLs by `<link>` size. */
interface CachedIcon {
  colors: string;
  svg: string;
  png: Record<string, string>;
}

/** PNG sizes by `<link sizes>`, and whether each is a home-screen icon drawn on the background. */
const PNG_SIZES = { '16x16': [16, false], '32x32': [32, false], '180x180': [180, true] } as const;

async function rasterize(colors: BrandColors): Promise<Record<string, string>> {
  const load = async (background: boolean) => {
    const image = new Image();
    image.src = svgDataUrl(brandIconSvg(colors, { background }));
    await image.decode();
    return image;
  };
  const [bare, filled] = await Promise.all([load(false), load(true)]);
  const out: Record<string, string> = {};
  for (const [key, [size, background]] of Object.entries(PNG_SIZES)) {
    const image = background ? filled : bare;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) continue;
    ctx.drawImage(image, 0, 0, size, size);
    out[key] = canvas.toDataURL('image/png');
  }
  return out;
}

function setLinks(svgUrl: string, png: Record<string, string>) {
  document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"], link[rel="apple-touch-icon"]').forEach((link) => {
    if (link.type === 'image/svg+xml') link.href = svgUrl;
    else {
      const url = png[link.sizes.value || (link.rel === 'apple-touch-icon' ? '180x180' : '32x32')];
      if (url) link.href = url;
    }
  });
}

function readCache(): CachedIcon | null {
  try {
    const raw = localStorage.getItem(BRAND_ICON_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as CachedIcon) : null;
  } catch {
    return null;
  }
}

/**
 * Points the page's favicon and touch icon links at the mark in the given colors, and caches the
 * result so the next visit shows it from the first paint.
 */
let applying = 0;

export async function applyBrandIcon(colors: BrandColors): Promise<void> {
  const run = ++applying;
  const key = `${colors.tile}${colors.from}${colors.to}`;
  const cached = readCache();
  if (cached?.colors === key) {
    setLinks(cached.svg, cached.png);
    return;
  }
  const svg = svgDataUrl(brandIconSvg(colors));
  setLinks(svg, {});
  let png: Record<string, string> = {};
  try {
    png = await rasterize(colors);
  } catch {
    // The SVG favicon still follows the theme; PNG links keep the static default.
  }
  // A newer theme change took over while this one was drawing.
  if (run !== applying) return;
  setLinks(svg, png);
  try {
    if (key === `${DEFAULT_BRAND_COLORS.tile}${DEFAULT_BRAND_COLORS.from}${DEFAULT_BRAND_COLORS.to}`) {
      localStorage.removeItem(BRAND_ICON_STORAGE_KEY);
    } else {
      localStorage.setItem(BRAND_ICON_STORAGE_KEY, JSON.stringify({ colors: key, svg, png } satisfies CachedIcon));
    }
  } catch {
    // Without storage the icon is applied once the app loads.
  }
}
