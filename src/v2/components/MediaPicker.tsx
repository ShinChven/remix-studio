import i18n from '../i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchLibraries, fetchLibrary, fetchLibraryItems, fetchProject, fetchProjectAlbum, fetchProjectAssets, fetchProjects, imageDisplayUrl } from '../../api';
import { getLastMediaPickerSource, setLastMediaPickerSource } from '../../lib/media-picker-memory';
import { projectMediaType } from '../../lib/project-media';
import { Button, Dialog, FilterChip, Icon, MenuButton, MenuItem, Select, Text, useMediaQuery } from '../../m3';
import type { AlbumItem, AlbumItemSort, AspectRatioCount, Library, LibraryItem, LibraryType, Project, ProjectAssetEntry, ProjectAssetSort, ProjectType } from '../../types';
import { PAGE_SIZES } from '../lib/useListParams';
import { usePaginationScroll } from '../lib/usePaginationScroll';
import { kindMeta } from '../ui/entityMeta';
import { KindBadge } from '../ui/KindBadge';
import { EmptyState, LoadingState } from '../ui/Page';
import { PagedFooter, PageSizeSelect } from '../ui/PagedFooter';
import { SearchField } from '../ui/SearchField';
import { Segmented } from '../ui/Toolbar';

export type PickerSourceKind = 'library' | 'album' | 'assets';
export type UniversalPickerSort = AlbumItemSort;

const DEFAULT_ITEM_PAGE_SIZE = 100;
/** The assets endpoint returns at most 200 files a page, so there is no "All" for them. */
const ASSET_PAGE_SIZES = PAGE_SIZES.filter((size) => size !== 'all' && size <= 200);

export interface UniversalPickedItem {
  sourceKind: PickerSourceKind;
  sourceId: string;
  sourceName: string;
  itemId: string;
  type: LibraryType;
  title?: string;
  value: string;
  previewUrl?: string;
  thumbnailUrl?: string;
  optimizedUrl?: string;
  rawUrl?: string;
  size?: number;
  optimizedSize?: number;
  createdAt?: number;
}

interface PickerSource {
  id: string;
  kind: PickerSourceKind;
  name: string;
  description?: string;
  type: LibraryType;
  /** Unknown for project assets until they are listed. */
  itemCount?: number;
  createdAt?: number;
}

interface PickerItem extends UniversalPickedItem {
  id: string;
  sourceLabel: string;
  aspectRatio?: string;
  quality?: string;
  resolution?: string;
}

export interface MediaPickerProps {
  isOpen: boolean;
  title?: string;
  allowedTypes?: LibraryType[];
  /** Albums only: list just these project types (a project without one is an image project). */
  projectTypes?: ProjectType[];
  defaultSourceKind?: PickerSourceKind;
  fixedSourceId?: string;
  sourceKinds?: PickerSourceKind[];
  /** Adds this project's stored files as a source, used or not. Media only: text has no files. */
  assetsProject?: Pick<Project, 'id' | 'name'>;
  multiple?: boolean;
  enableImageVersionSelection?: boolean;
  memoryKey?: string;
  onClose: () => void;
  onConfirm: (items: UniversalPickedItem[]) => void;
}

const ALL_TYPES: LibraryType[] = ['text', 'image', 'video', 'audio'];
const DEFAULT_SOURCE_KINDS: PickerSourceKind[] = ['library', 'album'];
const typeLabel = (type: LibraryType) => i18n.t(`v2.picker.types.${type}`);
const kindLabel = (kind: PickerSourceKind) => i18n.t(`v2.picker.kinds.${kind}`);
const SORTS: Array<{ value: UniversalPickerSort; icon: string }> = [
  { value: 'newest', icon: 'arrow_downward' },
  { value: 'oldest', icon: 'arrow_upward' },
  { value: 'name-asc', icon: 'sort_by_alpha' },
  { value: 'name-desc', icon: 'sort_by_alpha' },
];
const sortLabel = (value: UniversalPickerSort) => i18n.t(`v2.picker.sorts.${value}`);

function cssAspectRatio(value?: string) {
  const match = value?.trim().match(/^(\d+(?:\.\d+)?)\s*[:x]\s*(\d+(?:\.\d+)?)$/i);
  if (!match) return '1 / 1';
  const w = Number(match[1]);
  const h = Number(match[2]);
  return w && h ? `${w} / ${h}` : '1 / 1';
}

const itemLabel = (item: Pick<PickerItem, 'title' | 'rawUrl' | 'value' | 'itemId'>) => item.title || item.rawUrl || item.value || item.itemId;

function sortSources(items: PickerSource[], sort: UniversalPickerSort) {
  return [...items].sort((a, b) => {
    if (sort === 'name-asc' || sort === 'name-desc') {
      const diff = a.name.trim().localeCompare(b.name.trim(), undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id);
      return sort === 'name-asc' ? diff : -diff;
    }
    const diff = (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.id.localeCompare(b.id);
    return sort === 'newest' ? -diff : diff;
  });
}

function librarySortParams(sort: UniversalPickerSort): ['time' | 'name', 'asc' | 'desc'] {
  if (sort === 'oldest') return ['time', 'asc'];
  if (sort === 'name-asc') return ['name', 'asc'];
  if (sort === 'name-desc') return ['name', 'desc'];
  return ['time', 'desc'];
}

function fromLibraryItem(item: LibraryItem, source: PickerSource): PickerItem {
  return {
    sourceKind: 'library',
    sourceId: source.id,
    sourceName: source.name,
    sourceLabel: source.name,
    itemId: item.id,
    id: item.id,
    type: source.type,
    title: item.title,
    value: item.content,
    rawUrl: item.content,
    previewUrl: source.type === 'text' ? undefined : source.type === 'video' ? item.thumbnailUrl : item.thumbnailUrl || item.optimizedUrl || item.content,
    thumbnailUrl: item.thumbnailUrl,
    optimizedUrl: item.optimizedUrl,
    size: item.size,
    createdAt: item.createdAt,
  };
}

function fromAlbumItem(item: AlbumItem, source: PickerSource): PickerItem {
  const text = item.textContent || item.prompt || '';
  return {
    sourceKind: 'album',
    sourceId: source.id,
    sourceName: source.name,
    sourceLabel: source.name,
    itemId: item.id,
    id: item.id,
    type: source.type,
    title: item.prompt || item.textContent || undefined,
    value: source.type === 'text' ? text : item.imageUrl,
    rawUrl: source.type === 'text' ? text : item.imageUrl,
    previewUrl: source.type === 'text' ? undefined : source.type === 'video' ? item.thumbnailUrl : item.thumbnailUrl || item.optimizedUrl || item.imageUrl,
    thumbnailUrl: item.thumbnailUrl,
    optimizedUrl: item.optimizedUrl,
    size: item.size,
    optimizedSize: item.optimizedSize,
    createdAt: item.createdAt,
    aspectRatio: item.aspectRatio,
    quality: item.quality,
    resolution: item.resolution,
  };
}

const ASSET_SORTS: Record<UniversalPickerSort, ProjectAssetSort> = { newest: 'newest', oldest: 'oldest', 'name-asc': 'name', 'name-desc': 'name-desc' };

function fromAsset(asset: ProjectAssetEntry, source: PickerSource): PickerItem {
  const url = asset.primaryUrl || asset.previewUrl || '';
  const hasPreview = asset.previewKey !== asset.primaryKey;
  const previewRole = asset.variantKeys.find((variant) => variant.key === asset.previewKey)?.role;
  return {
    sourceKind: 'assets',
    sourceId: source.id,
    sourceName: source.name,
    sourceLabel: source.name,
    itemId: asset.id,
    id: asset.id,
    type: source.type,
    title: asset.name,
    value: url,
    rawUrl: url,
    // A video without a thumbnail previews as itself, which an <img> cannot show.
    previewUrl: source.type === 'image' || hasPreview ? asset.previewUrl : undefined,
    thumbnailUrl: hasPreview && previewRole === 'thumbnail' ? asset.previewUrl : undefined,
    size: asset.variantKeys.find((variant) => variant.key === asset.primaryKey)?.size || undefined,
    createdAt: asset.lastModified,
  };
}

function SortMenu({ value, onChange, label }: { value: UniversalPickerSort; onChange: (v: UniversalPickerSort) => void; label: string }) {
  const current = SORTS.find((s) => s.value === value) ?? SORTS[0];
  return (
    <MenuButton
      aria-label={label}
      trigger={(props) => (
        <Button {...props} variant="outlined" size="xs" icon={current.icon} trailingIcon="arrow_drop_down">
          {sortLabel(current.value)}
        </Button>
      )}
    >
      {SORTS.map((s) => (
        <MenuItem key={s.value} icon={s.icon} type="radio" checked={s.value === value} onSelect={() => onChange(s.value)}>
          {sortLabel(s.value)}
        </MenuItem>
      ))}
    </MenuButton>
  );
}

/** Aspect ratio filter for album items, with the count of each ratio. */
export function AspectRatioMenu({ options, selected, onChange }: { options: AspectRatioCount[]; selected: string[]; onChange: (ratios: string[]) => void }) {
  const { t } = useTranslation();
  const active = selected.length > 0;
  return (
    <MenuButton
      aria-label={t('projectViewer.album.aspectRatioFilter')}
      trigger={(props) => (
        <Button {...props} variant={active ? 'tonal' : 'outlined'} size="xs" icon="filter_list" trailingIcon="arrow_drop_down">
          {active ? t('projectViewer.album.aspectRatioFilterCount', { count: selected.length }) : t('projectViewer.album.aspectRatioFilter')}
        </Button>
      )}
    >
      <MenuItem icon="select_all" selected={!active} onSelect={() => onChange([])}>
        {t('projectViewer.album.allAspectRatios')}
      </MenuItem>
      {options.map(({ ratio, count }) => (
        <MenuItem
          key={ratio}
          type="checkbox"
          keepOpen
          checked={selected.includes(ratio)}
          trailingText={String(count)}
          onSelect={() => onChange(selected.includes(ratio) ? selected.filter((r) => r !== ratio) : [...selected, ratio])}
        >
          {ratio}
        </MenuItem>
      ))}
    </MenuButton>
  );
}

/**
 * Picks items from libraries, project albums and one project's stored files: sources on the side (a menu on phones), then a
 * paged, searchable grid. Single mode picks on click; multiple mode collects a selection.
 */
export function MediaPicker({
  isOpen,
  title,
  allowedTypes = ALL_TYPES,
  projectTypes,
  defaultSourceKind = 'library',
  fixedSourceId,
  sourceKinds = DEFAULT_SOURCE_KINDS,
  assetsProject,
  multiple = true,
  enableImageVersionSelection = false,
  memoryKey,
  onClose,
  onConfirm,
}: MediaPickerProps) {
  const { t } = useTranslation();
  const compact = useMediaQuery('(max-width: 839.98px)');
  const allowedKey = allowedTypes.join('|');
  const kindsKey = sourceKinds.join('|');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const enabledTypes = useMemo(() => new Set(allowedTypes), [allowedKey]);
  const projectTypeKey = projectTypes?.join('|');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const projectTypeSet = useMemo(() => (projectTypes ? new Set<string>(projectTypes) : null), [projectTypeKey]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const assetsType = useMemo(() => allowedTypes.find((type) => type !== 'text'), [allowedKey]);
  const assetsProjectId = assetsProject?.id;
  const assetsProjectName = assetsProject?.name ?? '';
  const hasAssets = Boolean(assetsProjectId && assetsType) && !fixedSourceId;
  const enabledKinds = useMemo<PickerSourceKind[]>(
    () => [...sourceKinds.filter((k) => DEFAULT_SOURCE_KINDS.includes(k)), ...(hasAssets ? (['assets'] as const) : [])],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [kindsKey, hasAssets],
  );
  const memoryEnabled = !!memoryKey && !fixedSourceId;
  const remembered = useMemo(() => (memoryEnabled && isOpen ? getLastMediaPickerSource(memoryKey!) : null), [memoryEnabled, memoryKey, isOpen]);
  const preferredKind = remembered && enabledKinds.includes(remembered.kind) ? remembered.kind : defaultSourceKind;
  const initialKind = enabledKinds.includes(preferredKind) ? preferredKind : enabledKinds[0] || 'library';
  const initialSourceId = fixedSourceId || (remembered && remembered.kind === initialKind ? remembered.sourceId : null);

  const [activeKind, setActiveKind] = useState<PickerSourceKind>(initialKind);
  const [selectedTypes, setSelectedTypes] = useState<Set<LibraryType>>(() => new Set(allowedTypes));
  const [sourceQuery, setSourceQuery] = useState('');
  const [itemQuery, setItemQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [sourceSort, setSourceSort] = useState<UniversalPickerSort>('newest');
  const [itemSort, setItemSort] = useState<UniversalPickerSort>('newest');
  const [activeSourceId, setActiveSourceId] = useState<string | null>(null);
  const [libraries, setLibraries] = useState<Library[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [items, setItems] = useState<PickerItem[]>([]);
  const [ratioCounts, setRatioCounts] = useState<AspectRatioCount[]>([]);
  const [ratios, setRatios] = useState<string[]>([]);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [selectedMap, setSelectedMap] = useState<Record<string, PickerItem>>({});
  const [loadingSources, setLoadingSources] = useState(false);
  const [loadingItems, setLoadingItems] = useState(false);
  const [itemPage, setItemPage] = useState(1);
  const [itemPageSize, setItemPageSize] = useState<number | 'all'>(DEFAULT_ITEM_PAGE_SIZE);
  const [itemTotal, setItemTotal] = useState(0);
  const [itemPages, setItemPages] = useState(1);
  const [lastKey, setLastKey] = useState<string | null>(null);
  const [imageVersion, setImageVersion] = useState<'raw' | 'optimized'>('optimized');

  useEffect(() => {
    if (!isOpen) return;
    setActiveKind(initialKind);
    setSelectedTypes(new Set(allowedTypes));
    setSourceQuery('');
    setItemQuery('');
    setDebouncedQuery('');
    setActiveSourceId(initialSourceId);
    setSelectedKeys(new Set());
    setSelectedMap({});
    setItems([]);
    setRatioCounts([]);
    setRatios([]);
    setImageVersion('optimized');
    setItemPage(1);
    setItemTotal(0);
    setItemPages(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowedKey, initialKind, initialSourceId, isOpen, fixedSourceId]);

  // Each tab loads its sources the first time it shows during an opening.
  const loadedKinds = useRef(new Set<PickerSourceKind>());
  useEffect(() => {
    if (!isOpen) {
      loadedKinds.current.clear();
      return;
    }
    const kind = fixedSourceId ? initialKind : activeKind;
    if (loadedKinds.current.has(kind)) {
      setLoadingSources(false);
      return;
    }
    loadedKinds.current.add(kind);
    let cancelled = false;
    let done = false;
    (async () => {
      setLoadingSources(true);
      try {
        if (fixedSourceId) {
          if (initialKind === 'library') {
            const lib = await fetchLibrary(fixedSourceId).catch(() => null);
            if (!cancelled && lib) setLibraries([lib]);
          } else {
            const [proj, albumPage] = await Promise.all([fetchProject(fixedSourceId).catch(() => null), fetchProjectAlbum(fixedSourceId, { limit: 1 }).catch(() => null)]);
            if (!cancelled && proj) setProjects([{ ...proj, album: albumPage?.items || [], albumCount: albumPage?.total ?? proj.albumCount }]);
          }
        } else if (kind === 'library') {
          const result = await fetchLibraries(1, 500, undefined, false);
          if (!cancelled) setLibraries(result.items || []);
        } else if (kind === 'album') {
          const result = await fetchProjects(1, 500, undefined, 'all', false, true);
          if (!cancelled) setProjects(result.items || []);
        }
        done = true;
      } finally {
        if (!cancelled) setLoadingSources(false);
      }
    })();
    return () => {
      cancelled = true;
      if (!done) loadedKinds.current.delete(kind);
    };
  }, [activeKind, isOpen, fixedSourceId, initialKind]);

  const librarySources = useMemo<PickerSource[]>(
    () =>
      libraries
        .filter((l) => fixedSourceId === l.id || enabledTypes.has(l.type))
        .map((l) => ({ id: l.id, kind: 'library' as const, name: l.name, description: l.description, type: l.type, itemCount: l.itemCount ?? l.items?.length ?? 0, createdAt: l.createdAt })),
    [enabledTypes, libraries, fixedSourceId],
  );
  const albumSources = useMemo<PickerSource[]>(
    () =>
      projects
        .filter(
          (p) =>
            fixedSourceId === p.id ||
            (enabledTypes.has(projectMediaType(p) as LibraryType) && (!projectTypeSet || projectTypeSet.has(p.type || 'image')) && (p.albumCount ?? p.album?.length ?? 0) > 0),
        )
        .map((p) => ({
          id: p.id,
          kind: 'album' as const,
          name: p.name,
          description: p.description,
          type: projectMediaType(p) as LibraryType,
          itemCount: p.albumCount ?? p.album?.length ?? 0,
          createdAt: p.createdAt,
        })),
    [enabledTypes, projectTypeSet, projects, fixedSourceId],
  );

  const assetSources = useMemo<PickerSource[]>(
    () => (hasAssets ? [{ id: assetsProjectId!, kind: 'assets', name: assetsProjectName, type: assetsType! }] : []),
    [hasAssets, assetsProjectId, assetsProjectName, assetsType],
  );

  const sources = activeKind === 'library' ? librarySources : activeKind === 'album' ? albumSources : assetSources;
  const filteredSources = useMemo(() => {
    const q = compact || activeKind === 'assets' ? '' : sourceQuery.trim().toLowerCase();
    return sortSources(
      sources.filter((s) => fixedSourceId === s.id || (selectedTypes.has(s.type) && (!q || s.name.toLowerCase().includes(q) || s.description?.toLowerCase().includes(q)))),
      sourceSort,
    );
  }, [activeKind, compact, sourceQuery, sourceSort, selectedTypes, sources, fixedSourceId]);

  const activeSource = useMemo(() => filteredSources.find((s) => s.id === activeSourceId) || filteredSources[0] || null, [activeSourceId, filteredSources]);

  useEffect(() => {
    setActiveSourceId((current) => {
      if (loadingSources && current) return current;
      if (current && filteredSources.some((s) => s.id === current)) return current;
      return filteredSources[0]?.id || null;
    });
  }, [filteredSources, loadingSources]);

  useEffect(() => {
    setItems([]);
    setRatios((current) => (current.length === 0 ? current : []));
    setRatioCounts([]);
  }, [activeSource?.id, activeSource?.kind]);

  useEffect(() => {
    if (!isOpen || !memoryEnabled || !activeSource) return;
    setLastMediaPickerSource(memoryKey!, { kind: activeSource.kind, sourceId: activeSource.id });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, memoryEnabled, memoryKey, activeSource?.id, activeSource?.kind]);

  useEffect(() => {
    const handle = window.setTimeout(() => setDebouncedQuery(itemQuery.trim()), 250);
    return () => window.clearTimeout(handle);
  }, [itemQuery]);

  useEffect(() => {
    setItemPage(1);
  }, [activeSource?.id, activeSource?.kind, debouncedQuery, itemSort, itemPageSize, ratios]);

  const typeAllowed = !!activeSource && selectedTypes.has(activeSource.type);
  const isAssets = activeSource?.kind === 'assets';
  const pageSize = isAssets && itemPageSize === 'all' ? Math.max(...ASSET_PAGE_SIZES.map(Number)) : itemPageSize;
  const pageSizes = isAssets ? ASSET_PAGE_SIZES : PAGE_SIZES;
  const itemLimit = pageSize === 'all' ? 999999 : pageSize;

  // Each opening scans the project's files once; paging and searching reuse that scan.
  const assetsScanned = useRef(false);
  useEffect(() => {
    if (!isOpen) assetsScanned.current = false;
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !activeSource || !typeAllowed) {
      setItems([]);
      setItemTotal(0);
      setItemPages(1);
      if (!activeSource) setRatioCounts([]);
      return;
    }
    let cancelled = false;
    const source = activeSource;
    (async () => {
      setLoadingItems(true);
      try {
        if (source.kind === 'library') {
          const [sortBy, sortOrder] = librarySortParams(itemSort);
          const result = await fetchLibraryItems(source.id, itemPage, itemLimit, debouncedQuery || undefined, [], sortBy, sortOrder);
          if (cancelled) return;
          setItems((result.items || []).map((item) => fromLibraryItem(item, source)));
          setItemTotal(result.total ?? 0);
          setItemPages(Math.max(1, result.pages ?? 1));
          setRatioCounts([]);
        } else if (source.kind === 'assets') {
          const refresh = !assetsScanned.current;
          assetsScanned.current = true;
          const result = await fetchProjectAssets(source.id, {
            kind: source.type === 'text' ? undefined : source.type,
            q: debouncedQuery || undefined,
            sort: ASSET_SORTS[itemSort],
            pickable: true,
            page: itemPage,
            limit: itemLimit,
            refresh,
          });
          if (cancelled) return;
          setItems(result.items.map((asset) => fromAsset(asset, source)).filter((item) => item.value));
          setItemTotal(result.total);
          setItemPages(Math.max(1, result.pages));
          setRatioCounts([]);
        } else {
          const result = await fetchProjectAlbum(source.id, {
            page: itemPage,
            limit: itemLimit,
            sort: itemSort,
            aspectRatios: ratios.length > 0 ? ratios : undefined,
            q: debouncedQuery || undefined,
          });
          if (cancelled) return;
          setItems((result.items || []).filter((item) => (source.type === 'text' ? item.textContent || item.prompt : item.imageUrl)).map((item) => fromAlbumItem(item, source)));
          setItemTotal(result.total ?? 0);
          setItemPages(Math.max(1, result.pages ?? 1));
          setRatioCounts(result.aspectRatioCounts || []);
        }
      } finally {
        if (!cancelled) setLoadingItems(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSource?.id, activeSource?.kind, activeSource?.type, isOpen, typeAllowed, itemPage, itemLimit, itemSort, debouncedQuery, ratios]);

  const keyOf = (item: PickerItem) => `${item.sourceKind}:${item.sourceId}:${item.itemId}`;
  const keys = useMemo(() => items.map(keyOf), [items]);
  const byKey = useMemo(() => new Map(items.map((item) => [keyOf(item), item])), [items]);
  const selectedItems = useMemo(() => Object.values(selectedMap), [selectedMap]);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  usePaginationScroll({ page: itemPage, pageSize, containerRef: scrollRef, enabled: isOpen });
  const allSelected = keys.length > 0 && keys.every((k) => selectedKeys.has(k));
  const showVersion = enableImageVersionSelection && activeSource?.kind === 'album' && activeSource.type === 'image';
  const showRatios = activeSource?.kind === 'album' && (activeSource.type === 'image' || activeSource.type === 'video') && ratioCounts.length > 0;

  const resolve = (item: PickerItem): UniversalPickedItem => {
    if (!enableImageVersionSelection || item.sourceKind !== 'album' || item.type !== 'image') return item;
    if (imageVersion === 'optimized' && item.optimizedUrl) return { ...item, value: item.optimizedUrl, size: item.optimizedSize ?? item.size };
    return { ...item, value: item.rawUrl || item.value, size: item.size };
  };

  const resetSelection = () => {
    setSelectedKeys(new Set());
    setSelectedMap({});
  };

  const toggleType = (type: LibraryType) => {
    if (!enabledTypes.has(type)) return;
    setSelectedTypes((current) => {
      const next = new Set(current);
      if (next.has(type) && next.size > 1) next.delete(type);
      else next.add(type);
      return next;
    });
    resetSelection();
  };

  const switchKind = (kind: PickerSourceKind) => {
    setActiveKind(kind);
    setActiveSourceId(null);
    setItems([]);
    resetSelection();
  };

  const applyKeys = (next: Set<string>) => {
    setSelectedKeys(next);
    setSelectedMap((current) => {
      const map = { ...current };
      Object.keys(map).forEach((k) => {
        if (!next.has(k)) delete map[k];
      });
      next.forEach((k) => {
        const item = byKey.get(k);
        if (item) map[k] = item;
      });
      return map;
    });
  };

  const toggleItem = (key: string, shift: boolean) => {
    if (!multiple) {
      const item = byKey.get(key);
      if (!item) return;
      onConfirm([resolve(item)]);
      onClose();
      return;
    }
    const next = new Set(selectedKeys);
    if (shift && lastKey && lastKey !== key) {
      const a = keys.indexOf(lastKey);
      const b = keys.indexOf(key);
      if (a !== -1 && b !== -1) {
        const select = !next.has(key);
        for (let i = Math.min(a, b); i <= Math.max(a, b); i++) {
          if (select) next.add(keys[i]);
          else next.delete(keys[i]);
        }
      }
    } else if (next.has(key)) next.delete(key);
    else next.add(key);
    applyKeys(next);
    setLastKey(key);
  };

  const toggleAll = () => {
    if (!multiple) return;
    const next = new Set(selectedKeys);
    if (allSelected) keys.forEach((k) => next.delete(k));
    else keys.forEach((k) => next.add(k));
    applyKeys(next);
  };

  const submit = () => {
    if (selectedItems.length === 0) return;
    onConfirm(selectedItems.map(resolve));
    onClose();
  };

  const typeChips = enabledTypes.size > 1 && (
    <div className="flex flex-wrap gap-2">
      {ALL_TYPES.filter((type) => enabledTypes.has(type)).map((type) => (
        <FilterChip key={type} label={typeLabel(type)} icon={kindMeta(type).icon} selected={selectedTypes.has(type)} onClick={() => toggleType(type)} />
      ))}
    </div>
  );
  const kindSwitch = enabledKinds.length > 1 && (
    <Segmented<PickerSourceKind> value={activeKind} onChange={switchKind} options={enabledKinds.map((k) => ({ value: k, label: kindLabel(k) }))} fullWidth={!compact} />
  );

  return (
    <Dialog
      open={isOpen}
      onClose={onClose}
      fullScreen="compact"
      headline={title ?? t('v2.picker.title')}
      maxWidth={1280}
      className="v2-picker"
      confirmAction={
        multiple ? (
          <Button variant="filled" icon="check" disabled={selectedItems.length === 0} onClick={submit}>
            {t('v2.picker.add')}
          </Button>
        ) : undefined
      }
      actions={
        <div className="flex w-full items-center justify-between gap-3">
          <Text variant="body-medium" className="text-on-surface-variant">
            {multiple ? (
              t('v2.selection.selected', { count: selectedItems.length })
            ) : (
              t('v2.picker.clickToSelect')
            )}
          </Text>
          <div className="flex gap-2">
            <Button variant="text" onClick={onClose}>
              {t('confirmModal.cancel', 'Cancel')}
            </Button>
            {multiple && (
              <Button variant="filled" icon="check_circle" disabled={selectedItems.length === 0} onClick={submit}>
                {t('v2.picker.addSelected')}
              </Button>
            )}
          </div>
        </div>
      }
    >
      <div className="v2-picker__body" data-density="compact">
        {!fixedSourceId && !compact && (
          <aside className="v2-picker__sources">
            {kindSwitch}
            {typeChips}
            {activeKind !== 'assets' && (
              <>
                <SearchField shape="field" value={sourceQuery} onChange={setSourceQuery} placeholder={activeKind === 'library' ? t('v2.picker.searchLibraries') : t('v2.picker.searchProjects')} />
                <SortMenu value={sourceSort} onChange={setSourceSort} label={t('v2.picker.sortSources')} />
              </>
            )}
            <div className="v2-picker__source-list">
              {loadingSources ? (
                <LoadingState minHeight={160} />
              ) : filteredSources.length === 0 ? (
                <EmptyState size="inline" icon="search" title={t('v2.common.noMatches')} />
              ) : (
                filteredSources.map((source) => (
                  <button
                    key={`${source.kind}:${source.id}`}
                    type="button"
                    className="v2-picker__source m3-focus-ring"
                    data-active={source.id === activeSource?.id ? '' : undefined}
                    onClick={() => setActiveSourceId(source.id)}
                  >
                    <span className="flex min-w-0 items-center justify-between gap-2">
                      <Text as="span" variant="label-large" emphasized className="truncate">
                        {source.name}
                      </Text>
                      <KindBadge kind={source.type} size={24} />
                    </span>
                    <Text as="span" variant="body-small" className="line-clamp-2 opacity-75">
                      {source.kind === 'assets' ? t('v2.picker.assetsHint') : source.description || t('v2.project.itemCount', { count: source.itemCount ?? 0 })}
                    </Text>
                  </button>
                ))
              )}
            </div>
          </aside>
        )}

        <section className="v2-picker__main">
          <Text variant="label-small" className="truncate uppercase tracking-widest text-on-surface-variant">
            {activeSource ? `${kindLabel(activeSource.kind)} / ${activeSource.name} · ${t('v2.project.itemCount', { count: activeSource.itemCount ?? itemTotal })}` : t('v2.picker.noSource')}
          </Text>
          {!fixedSourceId && compact && (
            <div className="flex min-w-0 flex-col gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {kindSwitch}
                {activeKind !== 'assets' && (
                  <Select
                    variant="outlined"
                    aria-label={t('v2.picker.selectSource')}
                    value={activeSource?.id ?? null}
                    placeholder={t('v2.picker.selectSource')}
                    searchable
                    searchPlaceholder={activeKind === 'library' ? t('v2.picker.searchLibraries') : t('v2.picker.searchProjects')}
                    onChange={setActiveSourceId}
                    options={filteredSources.map((s) => ({ value: s.id, label: s.name, keywords: s.description }))}
                    className="min-w-40 flex-1"
                    fullWidth
                  />
                )}
              </div>
              {typeChips}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <SearchField shape="field" value={itemQuery} onChange={setItemQuery} placeholder={t('v2.picker.searchItems')} className="v2-picker__search" />
            {showVersion && (
              <Segmented<'raw' | 'optimized'>
                aria-label={t('projectViewer.copyToLibrary.versionToCopy')}
                value={imageVersion}
                onChange={setImageVersion}
                options={(['optimized', 'raw'] as const).map((v) => ({ value: v, label: t(`projectViewer.copyToLibrary.${v}`) }))}
              />
            )}
            {showRatios && <AspectRatioMenu options={ratioCounts} selected={ratios} onChange={setRatios} />}
            <SortMenu value={itemSort} onChange={setItemSort} label={t('v2.picker.sortItems')} />
            <PageSizeSelect
              value={pageSize}
              options={pageSizes}
              onChange={(size) => {
                setItemPageSize(size);
                setItemPage(1);
              }}
            />
            {multiple && (
              <Button variant={allSelected ? 'tonal' : 'outlined'} size="xs" icon={allSelected ? 'deselect' : 'select_all'} onClick={toggleAll}>
                {allSelected ? t('v2.selection.deselectAll') : t('v2.campaigns.form.selectAll')}
              </Button>
            )}
          </div>

          <div ref={scrollRef} className="v2-picker__grid-scroll" aria-busy={loadingItems}>
            {!activeSource ? (
              <EmptyState icon="layers" title={t('v2.picker.noSource')} description={t('v2.picker.noSourceHint')} />
            ) : loadingItems && items.length === 0 ? (
              <LoadingState label={t('v2.picker.loadingItems')} />
            ) : items.length === 0 ? (
              <EmptyState icon="search" title={t('v2.picker.noItems')} description={t('v2.common.noMatchesHint')} />
            ) : (
              <div className="v2-picker__grid">
                {items.map((item) => {
                  const key = keyOf(item);
                  const selected = selectedKeys.has(key);
                  return (
                    <button key={key} type="button" className="v2-pick m3-focus-ring" data-selected={selected ? '' : undefined} onClick={(e) => toggleItem(key, e.shiftKey)}>
                      {item.type === 'text' ? (
                        <span className="v2-pick__text">
                          <span className="flex items-center gap-1 text-on-surface-variant">
                            <Icon name="notes" size={14} />
                            <Text as="span" variant="label-small" className="uppercase">
                              {typeLabel('text')}
                            </Text>
                          </span>
                          <Text as="span" variant="body-small" className="line-clamp-5">
                            {item.value}
                          </Text>
                        </span>
                      ) : item.type === 'audio' ? (
                        <span className="v2-pick__media v2-pick__media--audio">
                          <Icon name="music_note" size={36} />
                        </span>
                      ) : (
                        <span className="v2-pick__media" style={{ aspectRatio: cssAspectRatio(item.aspectRatio) }}>
                          {item.previewUrl ? <img src={imageDisplayUrl(item.previewUrl)} alt={item.title || item.itemId} loading="lazy" /> : <KindBadge kind={item.type} size={48} />}
                        </span>
                      )}
                      <span className="v2-pick__caption">
                        <Text as="span" variant="label-medium" emphasized className="truncate">
                          {itemLabel(item)}
                        </Text>
                      </span>
                      {selected && (
                        <span className="v2-pick__check">
                          <Icon name="check" size={18} />
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
          {activeSource && (
            <PagedFooter
              page={itemPage}
              pageSize={pageSize}
              pageSizes={pageSizes}
              total={itemTotal}
              pages={itemPages}
              onPageChange={setItemPage}
              onPageSizeChange={(size) => {
                setItemPageSize(size);
                setItemPage(1);
              }}
            />
          )}
        </section>
      </div>
    </Dialog>
  );
}
