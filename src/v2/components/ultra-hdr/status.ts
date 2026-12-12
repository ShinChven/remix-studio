import type { AlbumItemHdrInfo } from '../../../types';

export type HdrItemStatus = AlbumItemHdrInfo['status'] | 'unset';

export interface HdrStatusMeta {
  icon: string;
  /** Color role of the status dot and chip. */
  tone: 'hdr' | 'running' | 'queued' | 'warning' | 'error' | 'neutral';
  labelKey: string;
  hintKey: string;
}

export const HDR_STATUS: Record<HdrItemStatus, HdrStatusMeta> = {
  ready: { icon: 'hdr_on', tone: 'hdr', labelKey: 'ultraHdr.statusReady', hintKey: 'ultraHdr.statusReadyHint' },
  processing: { icon: 'progress_activity', tone: 'running', labelKey: 'ultraHdr.statusProcessing', hintKey: 'ultraHdr.statusProcessingHint' },
  pending: { icon: 'schedule', tone: 'queued', labelKey: 'ultraHdr.statusPending', hintKey: 'ultraHdr.statusPendingHint' },
  stale: { icon: 'sync_problem', tone: 'warning', labelKey: 'ultraHdr.statusStale', hintKey: 'ultraHdr.statusStaleHint' },
  failed: { icon: 'error', tone: 'error', labelKey: 'ultraHdr.statusFailed', hintKey: 'ultraHdr.statusFailedHint' },
  unset: { icon: 'hdr_off', tone: 'neutral', labelKey: 'ultraHdr.statusUnset', hintKey: 'ultraHdr.statusUnsetHint' },
};

export function hdrStatusOf(hdr: AlbumItemHdrInfo | null | undefined): HdrItemStatus {
  return hdr?.status ?? 'unset';
}
