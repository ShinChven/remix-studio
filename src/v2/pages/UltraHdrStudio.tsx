import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button, Icon, IconButton, Text, Tooltip, useElementSize, useMediaQuery } from '../../m3';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { EmptyState, ErrorState, LoadingState } from '../ui/Page';
import { Segmented } from '../ui/Toolbar';
import { useToast } from '../ui/useToast';
import { usePolling } from '../lib/usePolling';
import { useProjectLive } from '../lib/useProjectLive';
import { keepStableUrl } from '../lib/stableAlbumUrls';
import {
  batchUpdateUltraHdrParams,
  clearUltraHdrItems,
  downloadUltraHdrSingle,
  exportUltraHdrZip,
  generateUltraHdrGainMaps,
  getProjectUltraHdr,
  getProjectUltraHdrItems,
  getProjectUltraHdrStatus,
  previewUltraHdrItem,
  previewUltraHdrQuad,
  updateUltraHdrItemParams,
  UltraHdrSettingsConflictError,
  type UltraHdrStudioItem,
  type UltraHdrStudioResponse,
} from '../../api';
import type { UltraHdrCustomPreset, UltraHdrEncoding, UltraHdrParams } from '../../types';
import { composeUltraHdrFromBase64, composeUltraHdrUrl } from '../../lib/ultra-hdr-compositor';
import {
  DEFAULT_ULTRA_HDR_PARAMS,
  isBuiltInUltraHdrPreset,
  matchUltraHdrPreset,
  normalizeUltraHdrParams,
  sameUltraHdrLook,
  ULTRA_HDR_PRESETS,
  ultraHdrEncodingOf,
  ultraHdrLookOf,
  ultraHdrPresetParams,
  type UltraHdrBuiltInPresetId,
  type UltraHdrParamKey,
} from '../../lib/ultra-hdr-params';
import { FIT_VIEW, HdrStage, MAX_ZOOM, zoomAround, type CompareMode, type StageView } from '../components/ultra-hdr/HdrStage';
import { HdrInspector } from '../components/ultra-hdr/HdrInspector';
import { HdrFilmstrip, matchesFilter, type FilterMode } from '../components/ultra-hdr/HdrFilmstrip';
import { hdrStatusOf } from '../components/ultra-hdr/status';
import { useHdrPresets } from '../components/ultra-hdr/useHdrPresets';
import { ManageHdrPresetsDialog, SaveHdrPresetDialog } from '../components/ultra-hdr/HdrPresetDialogs';
import { useGoBackTo } from '../lib/returnAddress';

const QUAD_PRESETS: UltraHdrBuiltInPresetId[] = ['cinema_natural', 'cinema_dramatic', 'high_impact'];
const MODE_KEY = 'v2.ultraHdr.mode';
const LABELS_KEY = 'v2.ultraHdr.labels';
const MODES: CompareMode[] = ['side', 'split', 'quad', 'single'];
const MODE_ICONS: Record<CompareMode, string> = { side: 'view_column_2', split: 'compare', quad: 'grid_view', single: 'crop_original' };

function readMode(): CompareMode {
  try {
    const v = localStorage.getItem(MODE_KEY);
    if (v && (MODES as string[]).includes(v)) return v as CompareMode;
  } catch {
    // Falls back to the default.
  }
  return 'split';
}

function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // The choice then lasts for this visit only.
  }
}

function paramsOf(item: UltraHdrStudioItem | null, fallback: UltraHdrParams, customPresets: readonly UltraHdrCustomPreset[]): UltraHdrParams {
  const source = item?.hdr ?? fallback;
  return normalizeUltraHdrParams({ ...source, preset: source.preset ?? undefined }, { customPresets });
}

/** Width over height of an "16:9"-style ratio, 16/9 when unknown. */
function aspectOf(value?: string): number {
  const m = value?.trim().match(/^(\d+(?:\.\d+)?)\s*[:x]\s*(\d+(?:\.\d+)?)$/i);
  const w = m ? Number(m[1]) : 0;
  const h = m ? Number(m[2]) : 0;
  return w > 0 && h > 0 ? w / h : 16 / 9;
}

/** A change made while this page's own previous save to the image is still on its way. */
const AFTER_OWN_SAVE = Symbol('after own save');

/** Each fetch signs URLs anew; keep the ones on screen so images are not downloaded again. */
function stabilizeItem(old: UltraHdrStudioItem | undefined, item: UltraHdrStudioItem): UltraHdrStudioItem {
  if (!old) return item;
  return {
    ...item,
    thumbnailUrl: keepStableUrl(old.thumbnailUrl, item.thumbnailUrl),
    optimizedUrl: keepStableUrl(old.optimizedUrl, item.optimizedUrl),
    imageUrl: keepStableUrl(old.imageUrl, item.imageUrl),
    hdr: item.hdr && {
      ...item.hdr,
      optGainMapUrl: keepStableUrl(old.hdr?.optGainMapUrl, item.hdr.optGainMapUrl),
      gainMapUrl: keepStableUrl(old.hdr?.gainMapUrl, item.hdr.gainMapUrl),
    },
  };
}

function stabilize(prev: UltraHdrStudioResponse | null, next: UltraHdrStudioResponse): UltraHdrStudioResponse {
  if (!prev) return next;
  const byId = new Map(prev.items.map((it) => [it.albumItemId, it]));
  return { ...next, items: next.items.map((item) => stabilizeItem(byId.get(item.albumItemId), item)) };
}

function summarize(items: UltraHdrStudioItem[]): UltraHdrStudioResponse['summary'] {
  const count = (status: string) => items.filter((it) => it.hdr?.status === status).length;
  return {
    total: items.length,
    ready: count('ready'),
    pending: count('pending'),
    processing: count('processing'),
    stale: count('stale'),
    failed: count('failed'),
    unset: items.filter((it) => !it.hdr).length,
  };
}

/** Put freshly fetched entries in place of the ones asked for; an asked-for item that came back missing is gone. */
function mergeItems(prev: UltraHdrStudioResponse, asked: string[], fresh: UltraHdrStudioItem[]): UltraHdrStudioResponse {
  const askedIds = new Set(asked);
  const freshById = new Map(fresh.map((it) => [it.albumItemId, it]));
  const items = prev.items.flatMap((item) => {
    if (!askedIds.has(item.albumItemId)) return [item];
    const next = freshById.get(item.albumItemId);
    return next ? [stabilizeItem(item, next)] : [];
  });
  return { ...prev, items, summary: summarize(items) };
}

/** Resolves once the browser can paint the image, so swapping `src` never flashes a broken or blank frame. */
async function whenDecoded(url: string): Promise<void> {
  const img = new Image();
  img.src = url;
  try {
    await img.decode();
  } catch {
    // An undecodable image is still swapped in; the <img> then falls back via onError.
  }
}

export function UltraHdrStudio() {
  const { id: projectId } = useParams<{ id: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  /** The album's own address (page, filters) when the studio was opened from it. */
  const navigate = useNavigate();
  const goBackTo = useGoBackTo();
  const { t } = useTranslation();
  const toast = useToast();

  const rootRef = useRef<HTMLDivElement>(null);
  const { width } = useElementSize(rootRef);
  const stacked = width > 0 && width < 900;
  const compact = width > 0 && width < 600;
  const iconHeader = width > 0 && width < 760;
  const hdrDisplay = useMediaQuery('(dynamic-range: high)');

  const [data, setData] = useState<UltraHdrStudioResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const initialItem = useRef(searchParams.get('item'));
  const [activeId, setActiveId] = useState<string | null>(initialItem.current);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState<FilterMode>('all');
  const [mode, setModeState] = useState<CompareMode>(readMode);
  const [showLabels, setShowLabels] = useState(() => {
    try {
      return localStorage.getItem(LABELS_KEY) !== '0';
    } catch {
      return true;
    }
  });
  const [holdSdr, setHoldSdr] = useState(false);
  const [split, setSplit] = useState(50);
  const [view, setView] = useState<StageView>(FIT_VIEW);

  const [params, setParams] = useState<UltraHdrParams>(DEFAULT_ULTRA_HDR_PARAMS);
  // Settings changed here that have not reached the database yet. Every change is saved on its own
  // shortly after it is made; the database is the only record of an image's settings.
  const [dirty, setDirty] = useState(false);
  const [preview, setPreview] = useState<{ itemId: string; url: string | null; busy: boolean; failed: boolean }>({ itemId: '', url: null, busy: false, failed: false });
  const ownedPreviewUrl = useRef<string | null>(null);
  const [quad, setQuad] = useState<{ itemId: string; urls: Record<string, string>; busy: boolean }>({ itemId: '', urls: {}, busy: false });

  const [saving, setSaving] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [presetDialog, setPresetDialog] = useState<'save' | 'manage' | null>(null);
  const presets = useHdrPresets();
  // The preset the current look was last picked from, so edits to it can be saved back into it.
  const [editedFrom, setEditedFrom] = useState<string | undefined>(undefined);

  const setMode = (next: CompareMode) => {
    setModeState(next);
    store(MODE_KEY, next);
  };

  const loadData = useCallback(async (silent: boolean) => {
    if (!projectId) return;
    if (!silent) setLoading(true);
    try {
      const res = await getProjectUltraHdr(projectId);
      setData((prev) => stabilize(prev, res));
      setLoadError(null);
      setActiveId((prev) => {
        if (prev && res.items.some((it) => it.albumItemId === prev)) return prev;
        return res.items[0]?.albumItemId ?? null;
      });
    } catch (err: any) {
      if (!silent) setLoadError(err?.message || t('ultraHdr.loadFailed'));
    } finally {
      if (!silent) setLoading(false);
    }
  }, [projectId, t]);

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  const dataRef = useRef(data);
  dataRef.current = data;

  /**
   * Catch up with changes made elsewhere (the queue, another tab, the
   * assistant) without signing every file again: read each image's status,
   * then fetch only the entries that changed. A new or removed image means
   * the list itself changed, so that reloads it whole.
   */
  const syncData = useCallback(async () => {
    const current = dataRef.current;
    if (!projectId || !current) return;
    const status = await getProjectUltraHdrStatus(projectId);
    const known = new Set(current.items.map((it) => it.albumItemId));
    if (status.total !== current.items.length || status.items.some((row) => !known.has(row.albumItemId))) {
      await loadData(true);
      return;
    }
    const rows = new Map(status.items.map((row) => [row.albumItemId, row]));
    const changed = current.items
      .filter((it) => {
        const row = rows.get(it.albumItemId);
        return row ? row.updatedAt !== it.hdr?.updatedAt : it.hdr != null;
      })
      .map((it) => it.albumItemId);
    if (changed.length === 0) return;
    const fresh = await getProjectUltraHdrItems(projectId, changed);
    setData((prev) => (prev ? mergeItems(prev, changed, fresh) : prev));
  }, [projectId, loadData]);

  const liveConnected = useProjectLive(projectId, (change) => {
    if (change.reason.startsWith('hdr-')) void syncData();
    else if (change.reason.startsWith('album.') || change.reason === 'project.updated') void loadData(true);
  });

  // The change feed reports each finished image; the poll is the safety net
  // for a dropped feed, and is only a status read.
  const inFlight = Boolean(data && data.summary.pending + data.summary.processing > 0);
  usePolling(syncData, inFlight ? (liveConnected ? 15_000 : 2500) : false);

  const activeItem = useMemo(() => data?.items.find((it) => it.albumItemId === activeId) ?? null, [data, activeId]);

  // Saves run one after another, so the database ends with the last change made. Each change
  // remembers the settings it was made on top of (`base`), taken when it is made: the server
  // refuses it if the image's settings changed since, so newer settings saved elsewhere (the
  // assistant, another tab) are never overwritten by a change made on older ones.
  const pendingSave = useRef<{ itemId: string; params: UltraHdrParams; base: string | null | typeof AFTER_OWN_SAVE } | null>(null);
  // The image a save is on its way for, if any.
  const savingItem = useRef<string | null>(null);
  // What each image's saved settings were after this page's last save to it.
  const lastSaved = useRef(new Map<string, { paramsHash: string; updatedAt: number }>());
  /** The settings a save to `itemId` starts from: the newer of the page's data and its own last save. */
  const baseHashOf = (itemId: string): string | null => {
    const loaded = dataRef.current?.items.find((it) => it.albumItemId === itemId)?.hdr;
    const own = lastSaved.current.get(itemId);
    if (own && (!loaded || own.updatedAt >= (loaded.updatedAt ?? 0))) return own.paramsHash;
    return loaded?.paramsHash ?? null;
  };
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveChain = useRef<Promise<void>>(Promise.resolve());
  const flushRef = useRef<() => Promise<void>>(async () => {});
  flushRef.current = () => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    const job = pendingSave.current;
    pendingSave.current = null;
    if (job && projectId) {
      saveChain.current = saveChain.current.then(async () => {
        try {
          savingItem.current = job.itemId;
          const saved = await updateUltraHdrItemParams(projectId, job.itemId, {
            ...job.params,
            enqueue: false,
            ifParamsHash: job.base === AFTER_OWN_SAVE ? baseHashOf(job.itemId) : job.base,
          });
          if (saved.updatedAt != null) {
            lastSaved.current.set(job.itemId, { paramsHash: saved.paramsHash, updatedAt: saved.updatedAt });
          }
        } catch (err: any) {
          if (err instanceof UltraHdrSettingsConflictError) {
            // Someone else saved newer settings: keep theirs and show them, drop this change.
            pendingSave.current = null;
            lastSaved.current.delete(job.itemId);
            toast.error(t('ultraHdr.settingsConflict'));
          } else {
            toast.error(err?.message || t('ultraHdr.saveFailed'));
          }
        } finally {
          savingItem.current = null;
        }
        if (!pendingSave.current) {
          // Reload first, then let the controls show what the database holds.
          await loadData(true);
          if (!pendingSave.current) setDirty(false);
        }
      });
    }
    return saveChain.current;
  };
  /** Writes any change still waiting to the database, then resolves. */
  const flushSave = useCallback(() => flushRef.current(), []);
  const scheduleSave = (itemId: string, next: UltraHdrParams) => {
    const previous = pendingSave.current;
    const base = previous && previous.itemId === itemId
      ? previous.base
      // Made on top of this page's own save still on its way: start from that save's result.
      : savingItem.current === itemId ? AFTER_OWN_SAVE : baseHashOf(itemId);
    pendingSave.current = { itemId, params: next, base };
    setDirty(true);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void flushRef.current(), 400);
  };
  // Leaving the studio keeps the last change.
  useEffect(() => () => void flushRef.current(), []);
  const filteredItems = useMemo(() => (data ? data.items.filter((it) => matchesFilter(it, filter)) : []), [data, filter]);
  const defaults = data?.project.hdrDefaultParams ?? DEFAULT_ULTRA_HDR_PARAMS;
  const savedParams = useMemo(() => paramsOf(activeItem, defaults, presets.custom), [activeItem, defaults, presets.custom]);

  // Keep ?item= in step with the current image, without adding history entries.
  useEffect(() => {
    if (!activeId || searchParams.get('item') === activeId) return;
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('item', activeId);
      return next;
    }, { replace: true });
  }, [activeId, searchParams, setSearchParams]);

  // A new image starts from its saved settings at fit size; saved settings that change elsewhere
  // (the assistant, another tab) replace the sliders unless there are unsaved edits.
  const lastItemId = useRef<string | null>(null);
  // The image whose saved settings the controls were last loaded from. Nothing is saved for an
  // image until its own settings are on screen, so a change can never land on the wrong image.
  const syncedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!activeItem) return;
    const switched = lastItemId.current !== activeItem.albumItemId;
    lastItemId.current = activeItem.albumItemId;
    if (switched) {
      void flushSave();
      syncedFor.current = activeItem.albumItemId;
      setParams(savedParams);
      setEditedFrom(savedParams.preset !== 'custom' ? savedParams.preset : undefined);
      setDirty(false);
      setView(FIT_VIEW);
      setHoldSdr(false);
    } else if (!dirty) {
      setParams(savedParams);
      setEditedFrom(savedParams.preset !== 'custom' ? savedParams.preset : undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeItem?.albumItemId, dirty, savedParams.preset, savedParams.stops, savedParams.knee, savedParams.curve, savedParams.sat, savedParams.gainMapQuality, savedParams.gainMapScale]);

  // A preset edited or removed elsewhere (the assistant, another tab) renames or unnames the current look.
  useEffect(() => {
    setParams((p) => {
      const preset = matchUltraHdrPreset(p, presets.custom, editedFrom);
      return preset === p.preset ? p : { ...p, preset };
    });
  }, [presets.custom, editedFrom]);

  // Drop the live preview of the previous image once it is no longer on screen.
  useEffect(() => () => {
    if (ownedPreviewUrl.current) URL.revokeObjectURL(ownedPreviewUrl.current);
    ownedPreviewUrl.current = null;
  }, [activeItem?.albumItemId]);

  const baseUrl = activeItem?.optimizedUrl || activeItem?.imageUrl || '';
  const hdr = activeItem?.hdr;
  const savedReady = Boolean(!dirty && hdr?.status === 'ready' && hdr.optGainMapUrl && hdr.gainMapMetadata && hdr.generatedHash === hdr.paramsHash);

  // HDR preview: the stored 2K gain map when the saved result is current, otherwise a live one.
  // The image on screen stays until the next one has decoded, so it never shows as broken.
  useEffect(() => {
    if (!projectId || !activeItem || !baseUrl) return;
    const itemId = activeItem.albumItemId;
    let cancelled = false;
    const controller = new AbortController();

    const show = async (url: string, owned: boolean) => {
      await whenDecoded(url);
      if (cancelled) {
        if (owned) URL.revokeObjectURL(url);
        return;
      }
      const previous = ownedPreviewUrl.current;
      ownedPreviewUrl.current = owned ? url : null;
      setPreview({ itemId, url, busy: false, failed: false });
      if (previous && previous !== url) requestAnimationFrame(() => URL.revokeObjectURL(previous));
    };
    const fail = () => {
      if (!cancelled) setPreview((p) => (p.itemId === itemId ? { ...p, busy: false, failed: true } : { itemId, url: null, busy: false, failed: true }));
    };

    setPreview((p) => (p.itemId === itemId ? { ...p, busy: true, failed: false } : { itemId, url: null, busy: true, failed: false }));

    if (savedReady && hdr?.optGainMapUrl && hdr.gainMapMetadata) {
      composeUltraHdrUrl(baseUrl, hdr.optGainMapUrl, hdr.gainMapMetadata, `${itemId}:${hdr.generatedHash}`)
        .then((url) => show(url, false))
        .catch(fail);
      return () => {
        cancelled = true;
      };
    }

    const timer = window.setTimeout(async () => {
      try {
        const res = await previewUltraHdrItem(projectId, itemId, params, controller.signal);
        if (cancelled) return;
        const url = await composeUltraHdrFromBase64(baseUrl, res.gainMapBase64, res.metadata);
        await show(url, true);
      } catch {
        fail();
      }
    }, 200);

    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, activeItem?.albumItemId, baseUrl, savedReady, hdr?.generatedHash, hdr?.optGainMapUrl, params.stops, params.knee, params.curve, params.sat, params.gainMapQuality, params.gainMapScale]);

  // Preset previews for the quad view.
  useEffect(() => {
    if (mode !== 'quad' || !projectId || !activeItem || !baseUrl) return;
    const itemId = activeItem.albumItemId;
    let cancelled = false;
    const controller = new AbortController();
    const created: string[] = [];
    setQuad({ itemId, urls: {}, busy: true });
    const encoding = ultraHdrEncodingOf(params);
    previewUltraHdrQuad(projectId, itemId, QUAD_PRESETS.map((id) => ({ ...ultraHdrPresetParams(id), ...encoding })), controller.signal)
      .then(async (res) => {
        const urls: Record<string, string> = {};
        for (let i = 0; i < QUAD_PRESETS.length; i++) {
          const v = res.variants[i];
          if (!v || cancelled) continue;
          const url = await composeUltraHdrFromBase64(baseUrl, v.gainMapBase64, v.metadata);
          created.push(url);
          await whenDecoded(url);
          urls[QUAD_PRESETS[i]] = url;
        }
        if (!cancelled) setQuad({ itemId, urls, busy: false });
      })
      .catch(() => {
        if (!cancelled) setQuad({ itemId, urls: {}, busy: false });
      });
    return () => {
      cancelled = true;
      controller.abort();
      // The tiles are hidden by now (another image or another view), so the URLs can go.
      requestAnimationFrame(() => created.forEach((u) => URL.revokeObjectURL(u)));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, projectId, activeItem?.albumItemId, baseUrl, params.gainMapQuality, params.gainMapScale]);

  const step = useCallback((delta: number) => {
    if (filteredItems.length === 0) return;
    const idx = filteredItems.findIndex((it) => it.albumItemId === activeId);
    const next = filteredItems[(idx + delta + filteredItems.length) % filteredItems.length];
    setActiveId(next.albumItemId);
  }, [filteredItems, activeId]);

  // Shortcuts. Keys that belong to a focused control (Space on a button, arrows on a slider) are left alone.
  useEffect(() => {
    const ownsKey = (target: EventTarget | null, key: string) => {
      if (!(target instanceof HTMLElement)) return false;
      if (target.closest('input, textarea, select, [contenteditable="true"], [role="slider"], [role="menu"], [role="dialog"]')) return true;
      return key === ' ' && Boolean(target.closest('button, a, [role="checkbox"], [role="radio"]'));
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (clearOpen || presetDialog || e.metaKey || e.ctrlKey || e.altKey || ownsKey(e.target, e.key)) return;
      if (e.key === ' ') {
        e.preventDefault();
        setHoldSdr(true);
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault();
        step(1);
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault();
        step(-1);
      } else if (e.key === '0') {
        setView(FIT_VIEW);
      } else if (e.key === '1') {
        setView((v) => zoomAround(v, 2));
      } else if (e.key === '+' || e.key === '=') {
        setView((v) => zoomAround(v, v.zoom * 1.5));
      } else if (e.key === '-') {
        setView((v) => zoomAround(v, v.zoom / 1.5));
      } else if (e.key === 'l' || e.key === 'L') {
        setShowLabels((v) => {
          store(LABELS_KEY, v ? '0' : '1');
          return !v;
        });
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === ' ') setHoldSdr(false);
    };
    const onBlur = () => setHoldSdr(false);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [step, clearOpen, presetDialog]);

  const applyParams = (next: UltraHdrParams) => {
    if (!activeItem || syncedFor.current !== activeItem.albumItemId) return;
    setParams(next);
    scheduleSave(activeItem.albumItemId, next);
  };

  // A preset sets the look; gain map quality and size stay as they are.
  const selectPreset = (id: string) => {
    const look = isBuiltInUltraHdrPreset(id) ? ULTRA_HDR_PRESETS[id] : presets.custom.find((p) => p.id === id);
    if (!look) return;
    setEditedFrom(id);
    applyParams({ preset: id, ...ultraHdrLookOf(look), ...ultraHdrEncodingOf(params) });
  };

  const updateParam = (key: UltraHdrParamKey, value: number) => {
    const look = { ...ultraHdrLookOf(params), [key]: value };
    applyParams({ ...params, ...look, preset: matchUltraHdrPreset(look, presets.custom, editedFrom) });
  };

  const updateEncoding = (key: keyof UltraHdrEncoding, value: number) => {
    applyParams({ ...params, [key]: value });
  };

  const editedCustom = editedFrom ? presets.custom.find((p) => p.id === editedFrom) : undefined;
  const editedPreset = editedCustom && !sameUltraHdrLook(editedCustom, params) ? { id: editedCustom.id, name: editedCustom.name } : undefined;

  const handleUpdatePreset = async (id: string) => {
    const preset = presets.custom.find((p) => p.id === id);
    if (!preset) return;
    try {
      await presets.update(id, ultraHdrLookOf(params));
      setParams((p) => ({ ...p, preset: id }));
      toast.success(t('ultraHdr.presetUpdated', { name: preset.name }));
    } catch (err: any) {
      toast.error(err?.message || t('ultraHdr.presetSaveFailed'));
    }
  };

  const validItemIds = useMemo(() => new Set(data?.items.map((it) => it.albumItemId) ?? []), [data]);
  useEffect(() => {
    if (!data) return;
    setSelectedIds((prev) => {
      let changed = false;
      for (const id of prev) {
        if (!validItemIds.has(id)) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      return new Set([...prev].filter((id) => validItemIds.has(id)));
    });
  }, [data, validItemIds]);

  const targetIds = selectedIds.size > 0 ? Array.from(selectedIds) : undefined;

  const handleGenerateCurrent = async () => {
    if (!projectId || !activeItem) return;
    setSaving(true);
    try {
      await flushSave();
      await generateUltraHdrGainMaps(projectId, { albumItemIds: [activeItem.albumItemId] });
      toast.success(t('ultraHdr.enqueuedSingle'));
      await loadData(true);
    } catch (err: any) {
      toast.error(err?.message || t('ultraHdr.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleApplyBatch = async () => {
    if (!projectId) return;
    setBatchBusy(true);
    try {
      await flushSave();
      const res = await batchUpdateUltraHdrParams(projectId, { albumItemIds: targetIds, params, enqueue: false });
      setDirty(false);
      toast.success(t('ultraHdr.batchApplied', { count: res.updated }));
      await loadData(true);
    } catch (err: any) {
      toast.error(err?.message || t('ultraHdr.saveFailed'));
    } finally {
      setBatchBusy(false);
    }
  };

  const handleGenerate = async () => {
    if (!projectId) return;
    setGenerating(true);
    try {
      await flushSave();
      const ids = targetIds;
      const res = await generateUltraHdrGainMaps(projectId, { albumItemIds: ids });
      const skipped = res.skipped ?? 0;
      const inFlightCount = res.inFlight ?? 0;
      if (res.enqueued > 0 && skipped > 0) {
        toast.success(t('ultraHdr.enqueuedWithSkipped', { count: res.enqueued, skipped }));
      } else if (res.enqueued > 0) {
        toast.success(t('ultraHdr.enqueuedCount', { count: res.enqueued }));
      } else if (inFlightCount > 0) {
        toast.info(t('ultraHdr.alreadyInQueue', { count: inFlightCount }));
      } else if (ids && ids.length > 0 && skipped > 0) {
        toast.info(t('ultraHdr.nothingToGenerateSelected', { count: skipped }));
      } else {
        toast.info(t('ultraHdr.nothingToGenerate'));
      }
      await loadData(true);
    } catch (err: any) {
      toast.error(err?.message || t('ultraHdr.generateFailed'));
    } finally {
      setGenerating(false);
    }
  };

  const handleDownload = async () => {
    if (!projectId || !activeItem) return;
    setDownloading(true);
    try {
      await flushSave();
      await downloadUltraHdrSingle(projectId, activeItem.albumItemId);
    } catch (err: any) {
      toast.error(err?.message || t('ultraHdr.downloadFailed'));
    } finally {
      setDownloading(false);
    }
  };

  const handleExport = async () => {
    if (!projectId) return;
    setExporting(true);
    try {
      await flushSave();
      await exportUltraHdrZip(projectId, { albumItemIds: targetIds });
      toast.success(t('ultraHdr.exportStarted'), { action: { label: t('ultraHdr.viewExports'), onClick: () => navigate('/exports') } });
    } catch (err: any) {
      toast.error(err?.message || t('ultraHdr.exportFailed'));
    } finally {
      setExporting(false);
    }
  };

  const clearIds = targetIds ?? (activeItem ? [activeItem.albumItemId] : []);
  const handleClear = async () => {
    if (!projectId || clearIds.length === 0) return;
    try {
      await flushSave();
      const res = await clearUltraHdrItems(projectId, clearIds);
      toast.success(t('ultraHdr.clearedCount', { count: res.deleted }));
      setSelectedIds(new Set());
      setDirty(false);
      await loadData(true);
    } catch (err: any) {
      toast.error(err?.message || t('ultraHdr.clearFailed'));
    }
  };

  const toggleSelected = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const backHref = `/project/${projectId}?tab=album`;

  // The root stays mounted through loading so its width is measured from the first frame.
  if (loading || !data) {
    return (
      <div ref={rootRef} className="v2-hdr">
        {loading ? (
          <LoadingState minHeight={480} />
        ) : (
          <div className="v2-page" data-width="default">
            <ErrorState message={loadError || t('ultraHdr.loadFailed')} onRetry={() => void loadData(false)} retryLabel={t('ultraHdr.retry')} />
          </div>
        )}
      </div>
    );
  }

  const { summary } = data;
  const queued = summary.pending + summary.processing;
  const status = hdrStatusOf(activeItem?.hdr);
  const showPreview = preview.itemId === activeItem?.albumItemId;
  const hdrLabel = `Ultra HDR · +${params.stops.toFixed(1)} EV`;
  const selCount = selectedIds.size;

  const header = (
    <header className="v2-hdr__top">
      <IconButton icon="arrow_back" label={t('ultraHdr.backToAlbum')} tooltip onClick={() => goBackTo(backHref)} />
      <div className="v2-hdr__title">
        <Text as="h1" variant="title-medium" emphasized className="v2-hdr__name">
          {data.project.name}
        </Text>
        <div className="v2-hdr__meta">
          {!compact && (
            <span className="v2-hdr__brand">
              <Icon name="hdr_on" size={16} /> Ultra HDR
            </span>
          )}
          <span>{t('ultraHdr.summaryReady', { ready: summary.ready, total: summary.total })}</span>
          {queued > 0 && <span data-tone="running">{t('ultraHdr.summaryQueued', { count: queued })}</span>}
          {summary.failed > 0 && <span data-tone="error">{t('ultraHdr.summaryFailed', { count: summary.failed })}</span>}
        </div>
      </div>
      <Tooltip title={hdrDisplay ? t('ultraHdr.hdrDisplayOnHint') : t('ultraHdr.hdrDisplayOffHint')}>
        <span className="v2-hdr__display" data-on={hdrDisplay ? '' : undefined} tabIndex={0}>
          <Icon name={hdrDisplay ? 'hdr_on' : 'hdr_off'} size={18} />
          {!compact && (hdrDisplay ? t('ultraHdr.hdrDisplayOn') : t('ultraHdr.hdrDisplayOff'))}
        </span>
      </Tooltip>
      {data.items.length > 0 &&
        (iconHeader ? (
          <>
            <IconButton icon="auto_awesome" variant="tonal" label={selCount > 0 ? t('ultraHdr.generateSelected', { count: selCount }) : t('ultraHdr.generateAll')} tooltip disabled={generating} onClick={() => void handleGenerate()} />
            <IconButton icon="folder_zip" variant="filled" label={selCount > 0 ? t('ultraHdr.exportSelectedZip', { count: selCount }) : t('ultraHdr.exportZip')} tooltip disabled={exporting} onClick={() => void handleExport()} />
          </>
        ) : (
          <>
            <Button variant="tonal" icon="auto_awesome" loading={generating} onClick={() => void handleGenerate()}>
              {selCount > 0 ? t('ultraHdr.generateSelected', { count: selCount }) : t('ultraHdr.generateAll')}
            </Button>
            <Button variant="filled" icon="folder_zip" loading={exporting} onClick={() => void handleExport()}>
              {selCount > 0 ? t('ultraHdr.exportSelectedZip', { count: selCount }) : t('ultraHdr.exportZip')}
            </Button>
          </>
        ))}
    </header>
  );

  if (data.items.length === 0) {
    return (
      <div ref={rootRef} className="v2-hdr">
        <div className="v2-hdr__frame" data-empty="">
          {header}
          <EmptyState icon="hdr_on" shape="sunny" title={t('ultraHdr.emptyAlbum')} description={t('ultraHdr.emptyAlbumHint')} action={<Button variant="tonal" icon="arrow_back" onClick={() => goBackTo(backHref)}>{t('ultraHdr.backToAlbum')}</Button>} />
        </div>
      </div>
    );
  }

  const holdButton = mode === 'single' && (
    <Button
      variant={holdSdr ? 'filled' : 'tonal'}
      size="xs"
      icon="contrast"
      className="v2-hdr__hold"
      aria-pressed={holdSdr}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        setHoldSdr(true);
      }}
      onPointerUp={() => setHoldSdr(false)}
      onPointerCancel={() => setHoldSdr(false)}
      onContextMenu={(e) => e.preventDefault()}
    >
      {compact ? 'SDR' : t('ultraHdr.holdForSdr')}
    </Button>
  );

  return (
    <div ref={rootRef} className="v2-hdr" data-stacked={stacked ? '' : undefined}>
      <div className="v2-hdr__frame">
        {header}
        <div className="v2-hdr__body">
          <div className="v2-hdr__main">
            <div className="v2-hdr__tools">
              <Segmented
                aria-label={t('ultraHdr.modeLabel')}
                value={mode}
                onChange={setMode}
                options={MODES.map((m) => ({
                  value: m,
                  icon: MODE_ICONS[m],
                  label: <span className={compact ? 'sr-only' : undefined}>{t(`ultraHdr.mode.${m}`)}</span>,
                }))}
              />
              {holdButton}
              <span className="v2-hdr__spacer" />
              {mode !== 'quad' && (!compact || view.zoom > 1) && (
                <div className="v2-hdr__zoom">
                  {!compact && <IconButton icon="zoom_out" size="xs" label={t('ultraHdr.zoomOut')} tooltip disabled={view.zoom <= 1} onClick={() => setView((v) => zoomAround(v, v.zoom / 1.5))} />}
                  <Tooltip title={t('ultraHdr.fitView')}>
                    <button type="button" className="v2-hdr__zoom-value m3-focus-ring" onClick={() => setView(FIT_VIEW)} aria-label={t('ultraHdr.fitView')}>
                      {Math.round(view.zoom * 100)}%
                    </button>
                  </Tooltip>
                  {!compact && <IconButton icon="zoom_in" size="xs" label={t('ultraHdr.zoomIn')} tooltip disabled={view.zoom >= MAX_ZOOM} onClick={() => setView((v) => zoomAround(v, v.zoom * 1.5))} />}
                </div>
              )}
              <IconButton
                icon="label"
                selectedIcon="label_off"
                size="xs"
                selected={!showLabels}
                label={showLabels ? t('ultraHdr.hideTags') : t('ultraHdr.showTags')}
                tooltip
                onClick={() =>
                  setShowLabels((v) => {
                    store(LABELS_KEY, v ? '0' : '1');
                    return !v;
                  })
                }
              />
            </div>

            <HdrStage
              mode={mode}
              narrow={compact}
              aspect={aspectOf(activeItem?.aspectRatio)}
              sdrSrc={baseUrl}
              hdrSrc={showPreview ? preview.url : null}
              hdrLabel={hdrLabel}
              busy={!showPreview || preview.busy}
              failed={showPreview && preview.failed}
              showLabels={showLabels}
              holdSdr={holdSdr}
              view={view}
              onViewChange={setView}
              split={split}
              onSplitChange={setSplit}
              quad={QUAD_PRESETS.map((id) => ({
                id,
                label: t(`ultraHdr.presets.${id}`),
                src: quad.itemId === activeItem?.albumItemId ? quad.urls[id] ?? null : null,
                selected: params.preset === id,
              }))}
              quadBusy={quad.busy}
              onQuadPick={selectPreset}
            />

            {!stacked && (
              <p className="v2-hdr__hint">
                {mode === 'split' ? t('ultraHdr.hintSplit') : mode === 'single' ? t('ultraHdr.hintSingle') : mode === 'quad' ? t('ultraHdr.hintQuad') : t('ultraHdr.hintSide')}
              </p>
            )}

            <HdrFilmstrip
              compact={compact}
              allItems={data.items}
              items={filteredItems}
              activeId={activeId}
              selectedIds={selectedIds}
              filter={filter}
              generating={generating}
              onFilter={setFilter}
              onActivate={setActiveId}
              onToggle={toggleSelected}
              onSelectAll={() => setSelectedIds(new Set(filteredItems.map((it) => it.albumItemId)))}
              onClearSelection={() => setSelectedIds(new Set())}
              onGenerateSelected={() => void handleGenerate()}
            />
          </div>

          <HdrInspector
            compact={compact}
            status={status}
            error={activeItem?.hdr?.error}
            rawPurged={Boolean(activeItem?.rawPurgedAt)}
            params={params}
            dirty={dirty}
            saving={saving}
            generating={generating}
            batchBusy={batchBusy}
            downloading={downloading}
            selectedCount={selCount}
            presets={presets.options}
            editedPreset={editedPreset}
            gainMapSize={hdr?.status === 'ready' ? hdr.gainMapSize : undefined}
            onPreset={selectPreset}
            onParam={updateParam}
            onEncoding={updateEncoding}
            onSavePreset={() => setPresetDialog('save')}
            onUpdatePreset={(id) => void handleUpdatePreset(id)}
            onManagePresets={() => setPresetDialog('manage')}
            onGenerate={() => void handleGenerateCurrent()}
            onGenerateSelected={() => void handleGenerate()}
            onApplyBatch={() => void handleApplyBatch()}
            onDownload={() => void handleDownload()}
            onClear={() => setClearOpen(true)}
          />
        </div>
      </div>

      <SaveHdrPresetDialog
        open={presetDialog === 'save'}
        look={ultraHdrLookOf(params)}
        presets={presets}
        onSaved={(preset) => {
          setEditedFrom(preset.id);
          setParams((p) => ({ ...p, preset: preset.id }));
        }}
        onClose={() => setPresetDialog(null)}
      />
      <ManageHdrPresetsDialog
        open={presetDialog === 'manage'}
        look={ultraHdrLookOf(params)}
        presets={presets}
        onClose={() => setPresetDialog(null)}
      />

      <ConfirmDialog
        open={clearOpen}
        tone="danger"
        title={t('ultraHdr.clearConfirmTitle')}
        message={t('ultraHdr.clearConfirmMessage', { count: clearIds.length })}
        confirmLabel={t('ultraHdr.clearHdr')}
        onConfirm={handleClear}
        onClose={() => setClearOpen(false)}
      />
    </div>
  );
}
