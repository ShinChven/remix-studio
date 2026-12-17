import sharp, { type OverlayOptions } from 'sharp';

/**
 * A contact sheet: many images on one numbered grid, so a model can look over
 * an album without paying for each image on its own. Each image is fitted
 * whole into its square tile (never cropped), on a dark background, with its
 * number in the corner.
 */

export const CONTACT_SHEET_COLUMNS = 4;
export const CONTACT_SHEET_TILE = 256;
export const CONTACT_SHEET_GAP = 4;
export const CONTACT_SHEET_MAX_TILES = CONTACT_SHEET_COLUMNS * CONTACT_SHEET_COLUMNS;

export type ContactSheetTile = {
  /** The number drawn on the tile. */
  label: string;
  /** The image, or null for a tile whose file could not be read. */
  image: Buffer | null;
  /** Marks the tile as a video's poster frame. */
  video?: boolean;
};

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function badgeSvg(label: string, video: boolean, missing: boolean): Buffer {
  const text = `${escapeXml(label)}${video ? ' ▶' : ''}`;
  const width = 18 + text.length * 13;
  const note = missing
    ? `<text x="${CONTACT_SHEET_TILE / 2}" y="${CONTACT_SHEET_TILE / 2}" text-anchor="middle" dominant-baseline="middle" font-family="Arial, Helvetica, sans-serif" font-size="18" fill="#bbbbbb">unavailable</text>`
    : '';
  return Buffer.from(`
    <svg width="${CONTACT_SHEET_TILE}" height="${CONTACT_SHEET_TILE}" xmlns="http://www.w3.org/2000/svg">
      <rect x="4" y="4" rx="6" ry="6" width="${width}" height="30" fill="#000000" fill-opacity="0.72"/>
      <text x="13" y="20" dominant-baseline="middle" font-family="Arial, Helvetica, sans-serif" font-size="20" font-weight="700" fill="#ffffff">${text}</text>
      ${note}
    </svg>`);
}

async function renderTile(tile: ContactSheetTile): Promise<Buffer> {
  const background = { r: 24, g: 24, b: 24, alpha: 1 };
  const base = sharp({ create: { width: CONTACT_SHEET_TILE, height: CONTACT_SHEET_TILE, channels: 3, background } });
  const layers: OverlayOptions[] = [];
  let missing = !tile.image;
  if (tile.image) {
    try {
      const fitted = await sharp(tile.image)
        .rotate()
        .resize(CONTACT_SHEET_TILE, CONTACT_SHEET_TILE, { fit: 'contain', background, withoutEnlargement: false })
        .png()
        .toBuffer();
      layers.push({ input: fitted, top: 0, left: 0 });
    } catch {
      missing = true;
    }
  }
  layers.push({ input: badgeSvg(tile.label, Boolean(tile.video), missing), top: 0, left: 0 });
  return base.composite(layers).png().toBuffer();
}

/** One JPEG sheet of up to 16 tiles, four to a row. */
export async function buildContactSheet(tiles: ContactSheetTile[]): Promise<Buffer> {
  if (tiles.length === 0 || tiles.length > CONTACT_SHEET_MAX_TILES) {
    throw new Error(`A contact sheet holds 1 to ${CONTACT_SHEET_MAX_TILES} tiles (got ${tiles.length}).`);
  }
  const columns = Math.min(CONTACT_SHEET_COLUMNS, tiles.length);
  const rows = Math.ceil(tiles.length / CONTACT_SHEET_COLUMNS);
  const width = columns * CONTACT_SHEET_TILE + (columns - 1) * CONTACT_SHEET_GAP;
  const height = rows * CONTACT_SHEET_TILE + (rows - 1) * CONTACT_SHEET_GAP;
  const rendered = await Promise.all(tiles.map(renderTile));
  return sharp({ create: { width, height, channels: 3, background: { r: 0, g: 0, b: 0, alpha: 1 } } })
    .composite(rendered.map((input, index) => ({
      input,
      left: (index % CONTACT_SHEET_COLUMNS) * (CONTACT_SHEET_TILE + CONTACT_SHEET_GAP),
      top: Math.floor(index / CONTACT_SHEET_COLUMNS) * (CONTACT_SHEET_TILE + CONTACT_SHEET_GAP),
    })))
    .jpeg({ quality: 80 })
    .toBuffer();
}
