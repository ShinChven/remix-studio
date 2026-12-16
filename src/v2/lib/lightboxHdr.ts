import type { AlbumItem, AlbumItemHdrInfo } from '../../types';

type HdrSlot = AlbumItemHdrInfo | null;

/** Same gain map in the same state: only its signed URLs may differ. */
function sameHdr(a: HdrSlot, b: HdrSlot): boolean {
  if (!a || !b) return a === b;
  return (
    a.status === b.status
    && a.generatedHash === b.generatedHash
    && a.paramsHash === b.paramsHash
    && Boolean(a.optGainMapUrl) === Boolean(b.optGainMapUrl)
    && Boolean(a.gainMapMetadata) === Boolean(b.gainMapMetadata)
  );
}

/**
 * The HDR info an open lightbox should hold once the album has refreshed.
 * Items not on the refreshed page keep what they had, and an unchanged gain
 * map keeps its old entry, so a re-signed URL does not rebuild the composite.
 * Returns `current` itself when nothing changed.
 */
export function refreshLightboxHdr(
  albumItemIds: string[],
  current: HdrSlot[] | undefined,
  album: AlbumItem[],
): HdrSlot[] | undefined {
  const byId = new Map(album.map((item) => [item.id, item]));
  let changed = false;
  const next = albumItemIds.map((id, index) => {
    const prev = current?.[index] ?? null;
    const item = byId.get(id);
    if (!item) return prev;
    const fresh = item.hdr ?? null;
    if (sameHdr(prev, fresh)) return prev;
    changed = true;
    return fresh;
  });
  return changed ? next : current;
}

export interface LightboxEntries {
  images: string[];
  index: number;
  albumItemIds?: string[];
  hdrItems?: HdrSlot[];
}

/**
 * An open lightbox once some album items are gone. Images, item ids and gain
 * maps are pruned by the same positions, so every image keeps its own gain map.
 * Entries without an item id are matched by image URL. Returns `current` itself
 * when nothing was removed, and null when nothing is left.
 */
export function pruneLightboxEntries<T extends LightboxEntries>(
  current: T,
  deletedItemIds: ReadonlySet<string>,
  deletedImageUrls: ReadonlySet<string>,
): T | null {
  const kept: number[] = [];
  current.images.forEach((image, index) => {
    const albumItemId = current.albumItemIds?.[index];
    const deleted = albumItemId ? deletedItemIds.has(albumItemId) : deletedImageUrls.has(image);
    if (!deleted) kept.push(index);
  });

  if (kept.length === current.images.length) return current;
  if (kept.length === 0) return null;

  return {
    ...current,
    images: kept.map((i) => current.images[i]),
    albumItemIds: current.albumItemIds ? kept.map((i) => current.albumItemIds?.[i] || '') : undefined,
    hdrItems: current.hdrItems ? kept.map((i) => current.hdrItems?.[i] ?? null) : undefined,
    index: Math.min(current.index, kept.length - 1),
  };
}
