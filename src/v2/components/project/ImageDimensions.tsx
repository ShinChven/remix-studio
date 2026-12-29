import { useEffect, useState } from 'react';
import { fetchAlbumItemDimensions } from '../../../api';
import type { AlbumItem } from '../../../types';

/** An image's real width and height. Items saved before these were recorded are looked up. */
export function ImageDimensions({ projectId, item }: { projectId: string; item: AlbumItem }) {
  const known = item.width && item.height ? { width: item.width, height: item.height } : null;
  const [found, setFound] = useState<{ width: number; height: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const missing = !known;
  useEffect(() => {
    if (!missing) return;
    const controller = new AbortController();
    fetchAlbumItemDimensions(projectId, item.id, controller.signal).then(setFound).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [projectId, item.id, missing]);
  const size = known ?? found;
  return <span className="tabular-nums">{size ? `${size.width} × ${size.height}` : failed ? '–' : '…'}</span>;
}
