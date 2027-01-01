import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { albumOriginalUrl, getProjectUltraHdrStatus, imageDisplayUrl, startAlbumExport, startAutoTag, uploadAlbumFile, type AlbumExportVersion, type RawPurgeResult } from '../../../api';
import type { ProjectMediaType } from '../../../lib/project-media';
import { copyText, resourceRef, startResourceChat } from '../../../lib/resource-ref';
import { Button, Checkbox, Dialog, Icon, IconButton, LoadingIndicator, MenuDivider, MenuGroup, MenuItem, SubMenu, Text } from '../../../m3';
import type { AlbumItem, AlbumTagCount, AlbumTagMatch, AspectRatioCount, ProjectType } from '../../../types';
import { formatBytes, uiLocale } from '../../lib/format';
import { ActionMenu, type ActionMenuItem } from '../../ui/ActionMenu';
import { HoverMenuButton } from '../../ui/HoverMenuButton';
import { kindMeta } from '../../ui/entityMeta';
import { EmptyState } from '../../ui/Page';
import { ListSearch } from '../../ui/ListSearch';
import { PagedFooter } from '../../ui/PagedFooter';
import { PromptDialog } from '../../ui/PromptDialog';
import { FilterChip, TagLine } from '../../ui/ResultFilters';
import { useToast } from '../../ui/useToast';
import { AutoTagDialog } from '../AutoTagDialog';
import { AutoTagProgress } from '../AutoTagProgress';
import { TagDialog } from '../TagDialog';
import { ImageDimensions } from './ImageDimensions';
import { DetailBlock } from './JobDetails';
import { AlbumBatchTagDialog, AlbumDetailDialog, ExportPackageDialog, TextAlbumCompareDialog, TextAlbumDetailDialog, type AlbumBatchTagMode } from './AlbumDialogs';
import { AlbumTransferDialog, albumFilename, type AlbumTransferAction } from './AlbumTransferDialog';
import { RemixDialog, type RemixDefaults } from './RemixDialog';
import { PurgeRawDialog } from './PurgeRawDialog';
import { shortDate } from './JobRow';
import { SelectionBar, type SelectionAction } from '../../ui/SelectionBar';
import { ResultsBar } from './ResultsBar';

export interface AlbumLightboxData {
  images: string[];
  hdrItems?: Array<import('../../../types').AlbumItemHdrInfo | null>;
  index: number;
  albumItemIds?: string[];
  onDelete?: (index: number) => void;
  onIndexChange?: (index: number) => void;
}

export interface AlbumTabProps {
  /** The section switcher, shown in the bar. */
  nav: ReactNode;
  projectId: string;
  projectName: string;
  albumItems: AlbumItem[];
  selectedAlbumIds: ReadonlySet<string>;
  toggleSelectAllAlbum: (scopeIds?: string[]) => void;
  toggleAlbumSelection: (id: string, isShiftPressed: boolean, scopeIds?: string[]) => void;
  clearAlbumSelection: () => void;
  setAlbumItemsToDelete: (items: AlbumItem[]) => void;
  setShowDeleteAlbumModal: (show: boolean) => void;
  getProviderName: (id?: string) => string;
  getModelName: (providerId?: string, modelId?: string) => string;
  setLightboxData: (data: AlbumLightboxData | null) => void;
  onRenameAlbumItem: (itemId: string, filename: string) => Promise<AlbumItem>;
  onReuseWorkflow?: (item: AlbumItem) => void;
  reusingAlbumItemId?: string | null;
  onExportStarted: () => void;
  onAlbumItemsMoved?: (items: AlbumItem[]) => void;
  projectType?: ProjectType;
  sourceProjectType?: ProjectType;
  page: number;
  pageSize: number | 'all';
  total: number;
  pages: number;
  totalSize: number;
  aspectRatioCounts: AspectRatioCount[];
  sort: 'newest' | 'oldest';
  selectedAspectRatios: string[];
  tagCounts: AlbumTagCount[];
  selectedTags: string[];
  tagMatch: AlbumTagMatch;
  search: string;
  isLoading: boolean;
  onSearchChange: (search: string) => void;
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: number | 'all') => void;
  onSortChange: (sort: 'newest' | 'oldest') => void;
  onSelectedAspectRatiosChange: (ratios: string[]) => void;
  onSelectedTagsChange: (tags: string[]) => void;
  onTagMatchChange: (match: AlbumTagMatch) => void;
  onUpdateAlbumItemTags: (itemId: string, tags: string[]) => Promise<AlbumItem>;
  /** Image projects: the model and settings a remix starts from. Leaving it out hides remix. */
  remix?: RemixDefaults;
  /** Shows the drafts a remix just staged. */
  onShowDrafts?: () => void;
  /** Reloads the album after a change made here, such as a raw purge. */
  onAlbumChanged?: () => Promise<void> | void;
  onBatchUpdateAlbumTags: (options: { itemIds?: string[]; allAlbumItems?: boolean; add?: string[]; remove?: string[]; replace?: string[]; aspectRatios?: string[]; filterTags?: string[]; tagMatch?: AlbumTagMatch; q?: string }) => Promise<{ updated: number }>;
}

function cssAspectRatio(value?: string) {
  const match = value?.trim().match(/^(\d+(?:\.\d+)?)\s*[:x]\s*(\d+(?:\.\d+)?)$/i);
  if (!match) return '1 / 1';
  const w = Number(match[1]);
  const h = Number(match[2]);
  return w && h ? `${w} / ${h}` : '1 / 1';
}

const sizeLabel = formatBytes;

/**
 * The resolution or quality an item was made at. `standard` is only the
 * placeholder stored for models that offer no choice, so it is left out.
 */
function resolutionLabel(item: AlbumItem) {
  const value = item.resolution || item.quality;
  return value && value !== 'standard' ? value : undefined;
}

/** A clip length as `8s` or `1:05`. */
function formatDuration(seconds: number) {
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** File types the album upload takes, by album kind (the server checks the bytes). */
const UPLOAD_ACCEPT: Record<'image' | 'video' | 'audio', string> = {
  image: 'image/png,image/jpeg,image/webp,image/gif,image/heic,image/heif,.heic,.heif',
  video: 'video/mp4,video/webm,video/quicktime,video/x-matroska,.mkv',
  audio: 'audio/mpeg,audio/aac,audio/mp4,audio/x-m4a,audio/wav,audio/x-wav,audio/ogg,audio/webm,.mp3,.m4a,.wav,.aac,.ogg',
};

/** The project's results: a filterable, paged grid (or list, for text and audio) with bulk actions. */
export function AlbumTab(props: AlbumTabProps) {
  const {
    projectId,
    projectName,
    albumItems,
    selectedAlbumIds,
    toggleSelectAllAlbum,
    toggleAlbumSelection,
    setAlbumItemsToDelete,
    setShowDeleteAlbumModal,
    getProviderName,
    getModelName,
    setLightboxData,
    onRenameAlbumItem,
    onReuseWorkflow,
    reusingAlbumItemId,
    onExportStarted,
    onAlbumItemsMoved,
    projectType = 'image',
    sourceProjectType,
    page,
    pageSize,
    total,
    pages,
    totalSize,
    aspectRatioCounts,
    sort,
    selectedAspectRatios,
    tagCounts,
    selectedTags,
    tagMatch,
    search,
    isLoading,
  } = props;
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const navigate = useNavigate();
  const isText = projectType === 'text';
  const isVideo = projectType === 'video';
  const isAudio = projectType === 'audio';
  const isImageAlbum = !isText && !isVideo && !isAudio;
  const mediaType: ProjectMediaType = isText ? 'text' : isVideo ? 'video' : isAudio ? 'audio' : 'image';
  // Video and audio would need frames or a transcript first.
  const canAutoTag = mediaType === 'image' || mediaType === 'text';

  const [infoItem, setInfoItem] = useState<AlbumItem | null>(null);
  const [detailIndex, setDetailIndex] = useState<number | null>(null);
  const [compareOpen, setCompareOpen] = useState(false);
  const [exportItemIds, setExportItemIds] = useState<string[] | undefined>();
  const [exportOpen, setExportOpen] = useState(false);
  /** Images with a ready gain map in the whole album, once looked up for an export that reaches past the loaded page. */
  const [albumHdrReady, setAlbumHdrReady] = useState<number | null>(null);
  const [hdrChecking, setHdrChecking] = useState(false);
  const hdrCheckRef = useRef(0);
  const [transferAction, setTransferAction] = useState<AlbumTransferAction | null>(null);
  const [videoItem, setVideoItem] = useState<AlbumItem | null>(null);
  const [expandedAudio, setExpandedAudio] = useState<Set<string>>(new Set());
  const [playingAudio, setPlayingAudio] = useState<string | null>(null);
  const [renameItem, setRenameItem] = useState<AlbumItem | null>(null);
  const [tagItem, setTagItem] = useState<AlbumItem | null>(null);
  const [batchTagOpen, setBatchTagOpen] = useState(false);
  const [autoTagOpen, setAutoTagOpen] = useState(false);
  const [autoTagRunKey, setAutoTagRunKey] = useState(0);
  const [remixItems, setRemixItems] = useState<AlbumItem[] | null>(null);
  const [purgeOpen, setPurgeOpen] = useState(false);
  const canRemix = Boolean(props.remix) && mediaType === 'image';
  const canPurgeRaw = mediaType === 'image';
  const canUltraHdr = mediaType === 'image';
  const audioRefs = useRef<Record<string, HTMLAudioElement | null>>({});
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState<{ done: number; total: number } | null>(null);
  const uploadKind = mediaType === 'text' ? null : mediaType;
  /** Where an item came from: its model, or "Uploaded" for a file added by hand. */
  const sourceLabel = (item: AlbumItem) => (!item.jobId && !item.providerId ? t('projectViewer.album.uploaded') : getModelName(item.providerId, item.modelConfigId));
  /** The full provider and model an item was made with, for a tooltip. */
  const sourceTitle = (item: AlbumItem) => (!item.jobId && !item.providerId ? sourceLabel(item) : `${getProviderName(item.providerId)} · ${getModelName(item.providerId, item.modelConfigId)}`);
  const uploadLabel = isVideo ? t('projectViewer.album.uploadVideos') : isAudio ? t('projectViewer.album.uploadAudio') : t('projectViewer.album.uploadImages');

  /** Adds the picked files to the album one at a time, so one bad file does not stop the rest. */
  const uploadFiles = async (files: File[]) => {
    if (files.length === 0 || uploading) return;
    let added = 0;
    setUploading({ done: 0, total: files.length });
    for (const [index, file] of files.entries()) {
      try {
        await uploadAlbumFile(projectId, file);
        added += 1;
      } catch (err) {
        toast.error(t('projectViewer.album.uploadFailed', { name: file.name, message: err instanceof Error ? err.message : String(err) }));
      }
      setUploading({ done: index + 1, total: files.length });
    }
    setUploading(null);
    if (added > 0) {
      toast.success(added === files.length ? t('projectViewer.album.uploadDone', { count: added }) : t('projectViewer.album.uploadPartial', { count: added, total: files.length }));
      await props.onAlbumChanged?.();
    }
  };
  const openUploadPicker = () => uploadInputRef.current?.click();

  const hasRatioFilter = selectedAspectRatios.length > 0;
  const showRatioFilter = !isText && !isAudio && aspectRatioCounts.length > 0;
  const hasTagFilter = selectedTags.length > 0;
  const hasSearch = search.trim().length > 0;
  const itemIds = useMemo(() => albumItems.map((item) => item.id), [albumItems]);
  const selectedIds = useMemo(() => itemIds.filter((id) => selectedAlbumIds.has(id)), [itemIds, selectedAlbumIds]);
  const hasSelection = selectedIds.length > 0;
  const bulkIds = hasSelection ? selectedIds : itemIds;
  const useAllScope = !hasSelection && !hasRatioFilter && !hasTagFilter && !hasSearch;
  const selectedItems = albumItems.filter((item) => selectedAlbumIds.has(item.id));

  const toggleRatio = useCallback(
    (ratio: string) => props.onSelectedAspectRatiosChange(selectedAspectRatios.includes(ratio) ? selectedAspectRatios.filter((r) => r !== ratio) : [...selectedAspectRatios, ratio]),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedAspectRatios, props.onSelectedAspectRatiosChange],
  );
  const toggleTag = useCallback(
    (tag: string) => props.onSelectedTagsChange(selectedTags.includes(tag) ? selectedTags.filter((x) => x !== tag) : [...selectedTags, tag]),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedTags, props.onSelectedTagsChange],
  );

  const filterScope = () =>
    hasSelection
      ? { itemIds: selectedIds }
      : { allAlbumItems: true, aspectRatios: hasRatioFilter ? selectedAspectRatios : undefined, filterTags: hasTagFilter ? selectedTags : undefined, tagMatch, q: search };

  const purgeScope = hasSelection
    ? { itemIds: selectedIds }
    : { all: true, aspectRatios: hasRatioFilter ? selectedAspectRatios : undefined, tags: hasTagFilter ? selectedTags : undefined, tagMatch, q: search };

  const handlePurged = (result: RawPurgeResult) => {
    // Transparency is only found once the originals are read, so the preview can't have said so.
    const transparent = result.skipped.transparent ?? 0;
    if (result.purged > 0) {
      toast.success(t('projectViewer.purgeRaw.done', { count: result.purged, size: formatBytes(result.savedBytes) }));
    } else if (transparent === 0) {
      toast.info(t('projectViewer.purgeRaw.noneDone'));
    }
    if (transparent > 0) toast.info(t('projectViewer.purgeRaw.keptTransparent', { count: transparent }));
    if (result.failed > 0) toast.error(t('projectViewer.purgeRaw.someFailed', { count: result.failed }));
    void props.onAlbumChanged?.();
  };

  const applyBatchTags = async (mode: AlbumBatchTagMode, tags: string[]) => {
    try {
      // "Everything" means everything the filters select; the filters travel with the request.
      const { updated } = await props.onBatchUpdateAlbumTags({ ...filterScope(), add: mode === 'add' ? tags : undefined, remove: mode === 'remove' ? tags : undefined, replace: mode === 'replace' ? tags : undefined });
      toast.success(t('projectViewer.album.tagsBatchUpdated', { count: updated }));
    } catch (err) {
      toast.error((err as Error).message || t('projectViewer.album.tagsUpdateFailed'));
      throw err;
    }
  };

  const startAlbumAutoTag = async ({ onlyUntagged }: { onlyUntagged: boolean }) => {
    try {
      const { queued } = await startAutoTag({ kind: 'album', projectId }, { ...filterScope(), onlyUntagged, language: i18n.language });
      if (queued === 0) toast.info(t('autoTag.nothingToTag'));
      else toast.success(t('autoTag.started', { count: queued }));
      setAutoTagRunKey((key) => key + 1);
    } catch (err) {
      toast.error((err as Error).message || t('autoTag.startFailed'));
      throw err;
    }
  };

  // Each add or remove in the tag dialog saves on its own. Chain the writes so a
  // slow request can't land after a newer one and put back tags already removed.
  const tagSaveChainRef = useRef<Promise<void>>(Promise.resolve());
  const saveItemTags = (tags: string[]) => {
    if (!tagItem) return;
    const itemId = tagItem.id;
    tagSaveChainRef.current = tagSaveChainRef.current.then(async () => {
      try {
        await props.onUpdateAlbumItemTags(itemId, tags);
      } catch (err) {
        toast.error((err as Error).message || t('projectViewer.album.tagsUpdateFailed'));
      }
    });
  };

  const submitRename = async (value: string) => {
    if (!renameItem) return;
    const filename = value.trim();
    if (!filename) {
      toast.error(t('projectViewer.album.filenameRequired'));
      throw new Error('empty');
    }
    if (albumItems.some((item) => item.id !== renameItem.id && albumFilename(item).trim().toLowerCase() === filename.toLowerCase())) {
      toast.error(t('projectViewer.album.filenameDuplicate'));
      throw new Error('duplicate');
    }
    try {
      await onRenameAlbumItem(renameItem.id, filename);
      toast.success(t('projectViewer.album.filenameUpdated'));
    } catch (err) {
      toast.error((err as Error).message || t('projectViewer.album.filenameUpdateFailed'));
      throw err;
    }
  };

  const copyReference = async (item: AlbumItem) => {
    const reference = resourceRef.albumItem(projectId, item.id);
    try {
      await copyText(reference);
      toast.success(`${t('resourceRef.copied')} · ${reference}`);
    } catch {
      toast.error(`${t('resourceRef.copyFailed')} · ${reference}`);
    }
  };

  const toggleAudioPlayback = (id: string) => {
    const audio = audioRefs.current[id];
    if (!audio) return;
    if (!audio.paused) {
      audio.pause();
      return;
    }
    if (playingAudio && playingAudio !== id) audioRefs.current[playingAudio]?.pause();
    audio.play().catch(() => {});
  };

  const openExport = (isAll: boolean) => {
    const ids = isAll && useAllScope ? undefined : bulkIds;
    setExportItemIds(ids);
    setExportOpen(true);
    setAlbumHdrReady(null);
    const check = ++hdrCheckRef.current;
    const needsLookup = isImageAlbum && !ids && albumItems.length < total;
    setHdrChecking(needsLookup);
    if (!needsLookup) return;
    getProjectUltraHdrStatus(projectId)
      .then((status) => status.items.filter((item) => item.status === 'ready').length)
      .catch((error) => {
        console.warn('Failed to look up Ultra HDR images for the export', error);
        return null;
      })
      .then((ready) => {
        if (hdrCheckRef.current !== check) return;
        setAlbumHdrReady(ready);
        setHdrChecking(false);
      });
  };

  const handleExport = async (packageName: string, version: AlbumExportVersion, includeUltraHdr?: boolean) => {
    try {
      await startAlbumExport(projectId, exportItemIds, packageName, version, includeUltraHdr ? { includeUltraHdr: true } : {});
      onExportStarted();
      navigate('/exports');
      toast.success(t('projectViewer.album.exportQueued'));
    } catch (err) {
      toast.error(t('projectViewer.album.exportFailed', { message: (err as Error).message }));
      throw err;
    }
  };

  const openWatermarkExport = (ids: string[] | undefined, packageName?: string, version: AlbumExportVersion = 'raw', includeUltraHdr?: boolean) => {
    const params = new URLSearchParams();
    if (ids && ids.length > 0) {
      const scopeKey = `watermark-export:${projectId}:${Date.now()}`;
      sessionStorage.setItem(scopeKey, JSON.stringify(ids));
      params.set('scopeKey', scopeKey);
      params.set('count', String(ids.length));
    }
    params.set('version', version);
    if (packageName) params.set('name', packageName);
    if (includeUltraHdr !== undefined) params.set('hdr', includeUltraHdr ? '1' : '0');
    setExportOpen(false);
    navigate(`/project/${projectId}/export-watermark?${params.toString()}`, { state: { itemIds: ids, packageName, exportVersion: version, includeUltraHdr } });
  };

  const handleWatermarkExport = (packageName: string, version: AlbumExportVersion, includeUltraHdr?: boolean) => {
    openWatermarkExport(exportItemIds, packageName, version, includeUltraHdr);
  };

  const deleteItems = (items: AlbumItem[]) => {
    setAlbumItemsToDelete(items);
    setShowDeleteAlbumModal(true);
  };

  const openLightbox = (item: AlbumItem) => {
    if (isVideo) {
      setVideoItem(item);
      return;
    }
    const valid = albumItems.filter((a) => a.imageUrl);
    const idx = valid.findIndex((a) => a.id === item.id);
    setLightboxData({
      images: valid.map((a) => imageDisplayUrl(a.optimizedUrl || a.imageUrl)),
      hdrItems: valid.map((a) => a.hdr ?? null),
      index: idx >= 0 ? idx : 0,
      albumItemIds: valid.map((a) => a.id),
      onDelete: (i) => valid[i] && deleteItems([valid[i]]),
    });
  };

  const canWatermarkExport = mediaType === 'image';
  // Everything at once, or what the filters show: the same actions the selection gets.
  const scopeActions: ActionMenuItem[] = [
    { key: 'export', divider: Boolean(uploadKind), label: useAllScope ? t('projectViewer.album.exportAll') : t('projectViewer.album.exportPage'), icon: 'folder_zip', onSelect: () => openExport(true) },
    { key: 'export-watermark', hidden: !canWatermarkExport, label: t('v2.watermark.exportTitle'), icon: 'approval', onSelect: () => openWatermarkExport(useAllScope ? undefined : bulkIds) },
    { key: 'tag', label: useAllScope ? t('projectViewer.album.tagAll') : t('projectViewer.album.tagResults'), icon: 'sell', onSelect: () => setBatchTagOpen(true) },
    { key: 'autotag', hidden: !canAutoTag, label: useAllScope ? t('projectViewer.album.autoTagAll') : t('projectViewer.album.autoTagResults'), icon: 'wand_stars', onSelect: () => setAutoTagOpen(true) },
    { key: 'copy', label: useAllScope ? t('projectViewer.transfer.copyAllTo') : t('projectViewer.transfer.copyPageTo'), icon: 'content_copy', onSelect: () => setTransferAction('copy') },
    { key: 'ultra-hdr', hidden: !canUltraHdr, label: t('ultraHdr.openStudio'), icon: 'hdr_on', onSelect: () => navigate(`/project/${projectId}/ultra-hdr`) },
    { key: 'purge-raw', hidden: !canPurgeRaw, divider: true, label: useAllScope ? t('projectViewer.purgeRaw.actionAll') : t('projectViewer.purgeRaw.actionResults'), icon: 'photo_size_select_large', onSelect: () => setPurgeOpen(true) },
  ];
  // Adding files lives in the bar's overflow menu, ahead of the actions on what the album holds.
  const barMenuUpload: ActionMenuItem[] = uploadKind
    ? [{ key: 'upload', label: uploadLabel, icon: 'upload', disabled: uploading !== null, onSelect: openUploadPicker }]
    : [];
  const selectionMore: ActionMenuItem[] = [
    { key: 'export-watermark', hidden: !canWatermarkExport, label: t('v2.watermark.exportTitle'), icon: 'approval', onSelect: () => openWatermarkExport(selectedIds) },
    { key: 'autotag', hidden: !canAutoTag, label: t('projectViewer.album.autoTagSelected'), icon: 'wand_stars', onSelect: () => setAutoTagOpen(true) },
    { key: 'copy', label: t('projectViewer.transfer.copyTo'), icon: 'content_copy', onSelect: () => setTransferAction('copy') },
    { key: 'compare', hidden: !(isText && selectedIds.length > 1), label: t('projectViewer.album.compareSelected'), icon: 'view_column', onSelect: () => setCompareOpen(true) },
    { key: 'purge-raw', hidden: !canPurgeRaw, divider: true, label: t('projectViewer.purgeRaw.actionSelected'), icon: 'photo_size_select_large', onSelect: () => setPurgeOpen(true) },
  ];

  const itemMenu = (item: AlbumItem, opts: { media?: boolean; /** Offers the file itself (audio rows, which are not `media` cards). */ original?: boolean; className?: string } = {}) => {
    const items: ActionMenuItem[] = [
      { key: 'info', label: t('v2.project.details'), icon: 'info', onSelect: () => setInfoItem(item) },
      { key: 'rename', hidden: !opts.media, label: t('projectViewer.album.editFilename'), icon: 'edit', onSelect: () => setRenameItem(item) },
      { key: 'tags', label: t('projectViewer.album.editTags'), icon: 'sell', onSelect: () => setTagItem(item) },
      { key: 'reuse', hidden: !onReuseWorkflow, disabled: Boolean(reusingAlbumItemId), label: t('projectViewer.album.reuseWorkflow'), icon: 'history', onSelect: () => onReuseWorkflow?.(item) },
      { key: 'chat', label: t('resourceRef.startChat'), icon: 'chat', onSelect: () => startResourceChat(navigate, resourceRef.albumItem(projectId, item.id)) },
      { key: 'ref', label: t('resourceRef.copy'), icon: 'tag', onSelect: () => void copyReference(item) },
      { key: 'original', hidden: !opts.media && !opts.original, divider: true, label: item.rawPurgedAt ? t('projectViewer.purgeRaw.openKept') : t('projectViewer.album.openOriginal'), icon: 'open_in_new', href: albumOriginalUrl(projectId, item), target: '_blank' },
      { key: 'remix', hidden: !opts.media || !canRemix, label: t('v2.remix.action'), icon: 'auto_fix_high', onSelect: () => setRemixItems([item]) },
      { key: 'ultra-hdr', hidden: !opts.media || isVideo, label: t('ultraHdr.openStudio'), icon: 'hdr_on', onSelect: () => navigate(`/project/${projectId}/ultra-hdr?item=${encodeURIComponent(item.id)}`) },
      { key: 'watermark', hidden: !opts.media || isVideo, label: t('projectViewer.album.quickWatermark'), icon: 'approval', href: `/project/${projectId}/album/${item.id}/watermark`, target: '_blank' },
      { key: 'delete', divider: true, danger: true, label: t('projectViewer.common.delete'), icon: 'delete', onSelect: () => deleteItems([item]) },
    ];
    return <ActionMenu label={t('v2.project.moreActions')} items={items} size="xs" className={opts.className} />;
  };

  const activeFilterCount = selectedAspectRatios.length + selectedTags.length;
  const filtered = hasRatioFilter || hasTagFilter || hasSearch;

  const tools = (
    <>
      {uploadKind && (
        <>
          <input
            ref={uploadInputRef}
            type="file"
            multiple
            hidden
            accept={UPLOAD_ACCEPT[uploadKind]}
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = '';
              void uploadFiles(files);
            }}
          />
          {uploading && (
            <span className="v2-album-upload-progress" role="status">
              <LoadingIndicator size={24} aria-label={t('projectViewer.album.uploading', uploading)} />
              <Text as="span" variant="label-medium">{t('projectViewer.album.uploading', uploading)}</Text>
            </span>
          )}
        </>
      )}
      <ListSearch value={search} onChange={props.onSearchChange} label={t('projectViewer.album.searchPlaceholder')} />
      {(showRatioFilter || tagCounts.length > 0 || hasTagFilter || hasRatioFilter) && (
        <HoverMenuButton
          placement="bottom-end"
          aria-label={t('v2.project.filters')}
          trigger={(p) => <IconButton {...p} icon="filter_list" size="sm" variant={activeFilterCount > 0 ? 'tonal' : 'standard'} label={t('v2.project.filters')} />}
        >
          {showRatioFilter && (
            <SubMenu icon="aspect_ratio" label={hasRatioFilter ? t('projectViewer.album.aspectRatioFilterCount', { count: selectedAspectRatios.length }) : t('projectViewer.album.aspectRatioFilter')}>
              <MenuItem type="checkbox" checked={!hasRatioFilter} keepOpen onSelect={() => props.onSelectedAspectRatiosChange([])}>
                {t('projectViewer.album.allAspectRatios')}
              </MenuItem>
              <MenuDivider />
              {aspectRatioCounts.map(({ ratio, count }) => (
                <MenuItem key={ratio} type="checkbox" checked={selectedAspectRatios.includes(ratio)} keepOpen onSelect={() => toggleRatio(ratio)} trailingText={String(count)}>
                  {ratio}
                </MenuItem>
              ))}
            </SubMenu>
          )}
          {(tagCounts.length > 0 || hasTagFilter) && (
            <SubMenu icon="sell" label={hasTagFilter ? t('projectViewer.album.tagFilterCount', { count: selectedTags.length }) : t('projectViewer.album.tagFilter')}>
              <MenuItem type="radio" checked={tagMatch === 'all'} keepOpen onSelect={() => props.onTagMatchChange('all')}>
                {t('projectViewer.album.tagMatchAll')}
              </MenuItem>
              <MenuItem type="radio" checked={tagMatch === 'any'} keepOpen onSelect={() => props.onTagMatchChange('any')}>
                {t('projectViewer.album.tagMatchAny')}
              </MenuItem>
              <MenuDivider />
              <MenuItem type="checkbox" checked={!hasTagFilter} keepOpen onSelect={() => props.onSelectedTagsChange([])}>
                {t('projectViewer.album.allTags')}
              </MenuItem>
              {tagCounts.map(({ tag, count }) => (
                <MenuItem key={tag} type="checkbox" checked={selectedTags.includes(tag)} keepOpen onSelect={() => toggleTag(tag)} trailingText={String(count)}>
                  {tag}
                </MenuItem>
              ))}
            </SubMenu>
          )}
        </HoverMenuButton>
      )}
      <HoverMenuButton placement="bottom-end" aria-label={t('v2.project.viewOptions')} trigger={(p) => <IconButton {...p} icon="tune" size="sm" label={t('v2.project.viewOptions')} />}>
        <MenuGroup label={t('v2.project.sort')}>
          <MenuItem type="radio" icon="arrow_downward" checked={sort === 'newest'} onSelect={() => props.onSortChange('newest')}>
            {t('projectViewer.album.sortNewest')}
          </MenuItem>
          <MenuItem type="radio" icon="arrow_upward" checked={sort === 'oldest'} onSelect={() => props.onSortChange('oldest')}>
            {t('projectViewer.album.sortOldest')}
          </MenuItem>
        </MenuGroup>
      </HoverMenuButton>
    </>
  );

  const selectionActions: SelectionAction[] = [
    { key: 'export', label: t('v2.project.selectionExport'), icon: 'folder_zip', onClick: () => openExport(false) },
    { key: 'tag', label: t('v2.project.selectionTag'), icon: 'sell', onClick: () => setBatchTagOpen(true) },
    { key: 'move', label: t('v2.project.selectionMove'), icon: 'drive_file_move', onClick: () => setTransferAction('move') },
    { key: 'remix', hidden: !canRemix, label: t('v2.remix.action'), icon: 'auto_fix_high', onClick: () => setRemixItems(selectedItems) },
    { key: 'delete', label: t('projectViewer.common.delete'), icon: 'delete', danger: true, onClick: () => deleteItems(selectedItems) },
  ];

  const filterRow = filtered && (
    <>
      {hasSearch && <FilterChip label={`“${search}”`} removeLabel={t('projectViewer.album.clearSearch')} onRemove={() => props.onSearchChange('')} />}
      {selectedAspectRatios.map((ratio) => (
        <FilterChip key={`r:${ratio}`} label={ratio} removeLabel={ratio} onRemove={() => toggleRatio(ratio)} />
      ))}
      {selectedTags.map((tag) => (
        <FilterChip key={`t:${tag}`} label={`#${tag}`} removeLabel={t('projectViewer.album.tagRemove', { tag })} onRemove={() => toggleTag(tag)} />
      ))}
      {selectedTags.length > 1 && (
        <button type="button" className="v2-filter-link" onClick={() => props.onTagMatchChange(tagMatch === 'all' ? 'any' : 'all')}>
          {tagMatch === 'all' ? t('projectViewer.album.tagMatchAll') : t('projectViewer.album.tagMatchAny')}
        </button>
      )}
      <button
        type="button"
        className="v2-filter-link"
        onClick={() => {
          props.onSearchChange('');
          props.onSelectedAspectRatiosChange([]);
          props.onSelectedTagsChange([]);
        }}
      >
        {t('v2.project.clearFilters')}
      </button>
    </>
  );

  const emptyKind = kindMeta(mediaType);
  const target = isText ? t('projectViewer.album.collection') : isVideo ? t('projectViewer.album.reel') : isAudio ? t('projectViewer.album.audioCollection') : t('projectViewer.tabs.album').toLowerCase();
  const indexLabel = (index: number) => ((page - 1) * (pageSize === 'all' ? 0 : pageSize) + index + 1).toString().padStart(2, '0');

  const infoRows = (item: AlbumItem) =>
    [
      item.imageUrl ? { label: t('v2.project.filename'), value: albumFilename(item) } : null,
      !item.jobId && !item.providerId
        ? { label: t('projectViewer.album.source'), value: t('projectViewer.album.uploaded') }
        : { label: t('projectViewer.common.model'), value: `${getProviderName(item.providerId)} · ${getModelName(item.providerId, item.modelConfigId)}` },
      item.createdAt ? { label: t('v2.project.created'), value: new Date(item.createdAt).toLocaleString(uiLocale()) } : null,
      item.aspectRatio ? { label: t('projectViewer.settings.aspectRatio'), value: item.aspectRatio } : null,
      item.resolution || item.quality ? { label: item.resolution ? t('projectViewer.settings.resolution') : t('projectViewer.settings.quality'), value: item.resolution || item.quality } : null,
      mediaType === 'image' && item.imageUrl ? { label: t('v2.project.dimensions'), value: <ImageDimensions key={item.id} projectId={projectId} item={item} /> } : null,
      item.duration != null ? { label: t('v2.project.duration'), value: `${item.duration}s` } : null,
      item.format ? { label: t('projectViewer.settings.format'), value: item.format.toUpperCase() } : null,
      item.size || item.optimizedSize || item.thumbnailSize
        ? {
            label: t('v2.project.fileSizes'),
            value: [
              item.rawPurgedAt ? t('projectViewer.purgeRaw.badge') : null,
              item.size ? `${t(item.rawPurgedAt ? 'projectViewer.album.optimized' : 'projectViewer.album.raw')} ${sizeLabel(item.size)}` : null,
              item.optimizedSize ? `${t('projectViewer.album.optimized')} ${sizeLabel(item.optimizedSize)}` : null,
              item.thumbnailSize ? `${t('projectViewer.album.thumbnail')} ${sizeLabel(item.thumbnailSize)}` : null,
            ]
              .filter(Boolean)
              .join(' · '),
          }
        : null,
    ].filter(Boolean) as Array<{ label: string; value: ReactNode }>;

  const selecting = hasSelection;
  const selectBox = (item: AlbumItem, label: string, className: string) => (
    <span
      className={className}
      onClick={(e) => {
        e.stopPropagation();
        toggleAlbumSelection(item.id, e.shiftKey, itemIds);
      }}
    >
      <Checkbox checked={selectedAlbumIds.has(item.id)} onChange={() => undefined} tabIndex={-1} aria-label={label} />
    </span>
  );

  return (
    <section className="v2-results-section">
      <ResultsBar
        nav={props.nav}
        refreshing={isLoading && albumItems.length > 0}
        totalCount={albumItems.length}
        mobileCount={total}
        onSelectAll={() => toggleSelectAllAlbum(itemIds)}
        summary={total > 0 && (isText || isAudio ? t('v2.project.itemCount', { count: total }) : `${t('v2.project.itemCount', { count: total })} · ${formatBytes(totalSize)}`)}
        tools={tools}
        menuItems={[...barMenuUpload, ...(total > 0 ? scopeActions : [])]}
        below={filterRow}
      />

      {canAutoTag && <AutoTagProgress scope={{ kind: 'album', projectId }} runKey={autoTagRunKey} className="v2-pane-inset" />}

      {isLoading && albumItems.length === 0 ? (
        <div className="v2-results-loading">
          <LoadingIndicator />
        </div>
      ) : total === 0 && !filtered ? (
        <EmptyState
          icon={emptyKind.icon}
          shape={emptyKind.shape}
          className="v2-pane-empty"
          title={isText ? t('projectViewer.album.noTexts') : isVideo ? t('projectViewer.album.noVideos') : isAudio ? t('projectViewer.album.noAudios') : t('projectViewer.album.galleryEmpty')}
          description={t('projectViewer.album.emptyDescription', { target })}
        />
      ) : albumItems.length === 0 ? (
        <EmptyState icon="filter_alt_off" className="v2-pane-empty" title={t('projectViewer.album.noFilterMatches')} description={t('projectViewer.album.noFilterMatchesDescription')} />
      ) : isText ? (
        <div className="v2-joblist" data-selecting={selecting ? '' : undefined}>
          {albumItems.map((item, index) => (
            <div key={item.id} className="v2-line" data-selected={selectedAlbumIds.has(item.id) ? '' : undefined}>
              {selectBox(item, `#${index + 1}`, 'v2-line__check')}
              <span className="v2-line__index">{indexLabel(index)}</span>
              <button type="button" className="v2-line__main m3-focus-ring" title={t('projectViewer.album.viewTextDetails')} onClick={() => setDetailIndex(index)}>
                <Text as="span" variant="body-medium" className="v2-line__title">
                  {item.textContent || item.prompt}
                </Text>
                <Text as="span" variant="body-small" className="v2-line__meta">
                  {[getModelName(item.providerId, item.modelConfigId), resolutionLabel(item), shortDate(item.createdAt), (item.imageContexts?.length || 0) > 0 ? t('projectViewer.album.imageContexts', { count: item.imageContexts?.length || 0 }) : null].filter(Boolean).join(' · ')}
                </Text>
              </button>
              <span className="v2-line__tags">
                <TagLine tags={item.tags} onTagClick={toggleTag} limit={3} />
              </span>
              <span className="v2-line__actions">{itemMenu(item)}</span>
            </div>
          ))}
        </div>
      ) : isAudio ? (
        <div className="v2-joblist" data-selecting={selecting ? '' : undefined}>
          {albumItems.map((item, index) => {
            const expanded = expandedAudio.has(item.id);
            const playing = playingAudio === item.id;
            const toggleExpand = () =>
              setExpandedAudio((prev) => {
                const next = new Set(prev);
                if (next.has(item.id)) next.delete(item.id);
                else next.add(item.id);
                return next;
              });
            return (
              <div key={item.id} className="v2-line v2-line--audio" data-selected={selectedAlbumIds.has(item.id) ? '' : undefined} data-playing={playing ? '' : undefined} data-expanded={expanded ? '' : undefined}>
                <div className="v2-line__row">
                  {selectBox(item, `#${index + 1}`, 'v2-line__check')}
                  <IconButton icon={playing ? 'pause' : 'play_arrow'} variant={playing ? 'filled' : 'tonal'} size="sm" className="v2-line__play" label={playing ? t('projectViewer.album.pauseAudio') : t('projectViewer.album.playAudio')} onClick={() => toggleAudioPlayback(item.id)} />
                  <button type="button" className="v2-line__main m3-focus-ring" aria-expanded={expanded} title={expanded ? t('projectViewer.album.collapse') : t('projectViewer.album.expand')} onClick={toggleExpand}>
                    <Text as="span" variant="body-medium" className="v2-line__title">
                      {item.prompt}
                    </Text>
                    <Text as="span" variant="body-small" className="v2-line__meta">
                      {[sourceLabel(item), resolutionLabel(item), item.duration ? formatDuration(item.duration) : null, item.format?.toUpperCase(), item.size ? sizeLabel(item.size) : null, shortDate(item.createdAt)].filter(Boolean).join(' · ')}
                    </Text>
                  </button>
                  <span className="v2-line__tags">
                    <TagLine tags={item.tags} onTagClick={toggleTag} limit={3} />
                  </span>
                  <span className="v2-line__actions">{itemMenu(item, { original: true })}</span>
                </div>
                <audio
                  ref={(el) => {
                    audioRefs.current[item.id] = el;
                  }}
                  src={imageDisplayUrl(item.imageUrl)}
                  controls={expanded}
                  preload={expanded ? undefined : 'none'}
                  className={expanded ? 'v2-line__player' : 'hidden'}
                  onPlay={() => setPlayingAudio(item.id)}
                  onPause={() => setPlayingAudio((cur) => (cur === item.id ? null : cur))}
                  onEnded={() => setPlayingAudio((cur) => (cur === item.id ? null : cur))}
                />
                {expanded && (
                  <div className="v2-line__details">
                    <DetailBlock label={t('projectViewer.common.prompt')} copy={item.prompt}>
                      <Text variant="body-medium" className="whitespace-pre-wrap">
                        {item.prompt}
                      </Text>
                    </DetailBlock>
                    {item.textContent && (
                      <DetailBlock label={t('projectViewer.common.generatedText')} copy={item.textContent}>
                        <div className="v2-code-block">{item.textContent}</div>
                      </DetailBlock>
                    )}
                    <TagLine tags={item.tags} onTagClick={toggleTag} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="v2-shots" data-selecting={selecting ? '' : undefined}>
          {albumItems.map((item, index) => {
            const selected = selectedAlbumIds.has(item.id);
            const filename = albumFilename(item);
            return (
              <article key={item.id} id={`album-item-${item.id}`} className="v2-shot" data-selected={selected ? '' : undefined}>
                <div className="v2-shot__frame" style={{ aspectRatio: cssAspectRatio(item.aspectRatio) }}>
                  <button type="button" className="v2-shot__open" onClick={(e) => (selecting ? toggleAlbumSelection(item.id, e.shiftKey, itemIds) : openLightbox(item))} aria-label={isVideo ? t('projectViewer.album.playVideo') : filename}>
                    <img src={imageDisplayUrl(item.thumbnailUrl || item.imageUrl)} alt={item.prompt} referrerPolicy="no-referrer" loading="lazy" decoding="async" />
                    {isVideo && (
                      <span className="v2-shot__play">
                        <Icon name="play_arrow" size={28} filled />
                      </span>
                    )}
                  </button>
                  {selectBox(item, filename, 'v2-shot__check')}
                  <div className="v2-shot__tools">
                    <IconButton icon="delete" size="xs" className="v2-shot__tool" label={t('projectViewer.common.delete')} tooltip onClick={() => deleteItems([item])} />
                    {onReuseWorkflow && (
                      <IconButton
                        icon={reusingAlbumItemId === item.id ? <LoadingIndicator size={16} aria-hidden /> : 'history'}
                        size="xs"
                        className="v2-shot__tool"
                        label={t('projectViewer.album.reuseWorkflow')}
                        tooltip
                        disabled={Boolean(reusingAlbumItemId)}
                        onClick={() => onReuseWorkflow(item)}
                      />
                    )}
                    {itemMenu(item, { media: true, className: 'v2-shot__tool' })}
                  </div>
                  <span className="v2-shot__index">
                    <span className="v2-shot__badges">
                      {item.hdr?.status === 'ready' && (
                        <span className="v2-shot__hdr" role="img" aria-label="Ultra HDR">
                          <Icon name="hdr_on" size={16} />
                        </span>
                      )}
                      {item.aspectRatio && <span>{item.aspectRatio}</span>}
                      {resolutionLabel(item) && <span>{resolutionLabel(item)}</span>}
                      {isVideo && item.duration ? <span>{formatDuration(item.duration)}</span> : null}
                    </span>
                    <span>#{indexLabel(index)}</span>
                  </span>
                </div>
                <div className="v2-shot__caption">
                  <button type="button" className="v2-shot__name" title={`${filename}\n${t('v2.project.albumDetails.title')}`} onClick={() => setInfoItem(item)}>
                    {filename}
                  </button>
                  <span className="v2-shot__model" title={sourceTitle(item)}>
                    {sourceLabel(item)}
                  </span>
                  <span className="v2-shot__sub">{shortDate(item.createdAt)}</span>
                  <TagLine tags={item.tags} onTagClick={toggleTag} limit={3} />
                </div>
              </article>
            );
          })}
        </div>
      )}

      {total > 0 && <PagedFooter className="v2-results-footer" page={page} pageSize={pageSize} total={total} pages={pages} onPageChange={props.onPageChange} onPageSizeChange={props.onPageSizeChange} />}
      {total > 0 && albumItems.length > 0 && <p className="v2-results-total">{isText ? t('v2.project.itemCount', { count: total }) : `${t('v2.project.itemCount', { count: total })} · ${formatBytes(totalSize)}`}</p>}
      <SelectionBar selectedCount={selectedIds.length} totalCount={albumItems.length} onSelectAll={() => toggleSelectAllAlbum(itemIds)} onClear={props.clearAlbumSelection} actions={selectionActions} menuItems={selectionMore} />

      <Dialog open={videoItem !== null} onClose={() => setVideoItem(null)} maxWidth={1100} className="v2-video-dialog" headline={videoItem ? albumFilename(videoItem) : undefined} actions={<Button variant="text" onClick={() => setVideoItem(null)}>{t('projectViewer.common.close')}</Button>}>
        {videoItem && (
          <video
            src={imageDisplayUrl(videoItem.imageUrl)}
            poster={videoItem.optimizedUrl || videoItem.thumbnailUrl ? imageDisplayUrl(videoItem.optimizedUrl || videoItem.thumbnailUrl) : undefined}
            controls
            autoPlay
            className="v2-media-player max-h-[75vh]"
          />
        )}
      </Dialog>
      <AlbumDetailDialog
        projectId={projectId}
        item={infoItem}
        mediaType={mediaType}
        rows={infoItem ? infoRows(infoItem) : []}
        selectedTags={selectedTags}
        onTagClick={(tag) => {
          toggleTag(tag);
          setInfoItem(null);
        }}
        onClose={() => setInfoItem(null)}
      />
      <PromptDialog
        open={renameItem !== null}
        icon="edit"
        title={t('projectViewer.album.editFilename')}
        label={t('projectViewer.album.editFilename')}
        initialValue={renameItem ? albumFilename(renameItem) : ''}
        multiline
        confirmLabel={t('projectViewer.common.save')}
        cancelLabel={t('projectViewer.common.cancel')}
        onClose={() => setRenameItem(null)}
        onConfirm={submitRename}
      />
      {compareOpen && <TextAlbumCompareDialog items={selectedItems} setLightboxData={setLightboxData} onClose={() => setCompareOpen(false)} />}
      <TextAlbumDetailDialog items={albumItems} startIndex={detailIndex} setLightboxData={setLightboxData} onClose={() => setDetailIndex(null)} />
      <ExportPackageDialog
        open={exportOpen}
        defaultValue={`${(projectName || t('projectViewer.tabs.album')).replace(/[^a-zA-Z0-9-_]/g, '_')}_${t('projectViewer.tabs.album')}.zip`}
        itemCount={exportItemIds?.length ?? total}
        onClose={() => setExportOpen(false)}
        onSubmit={handleExport}
        onWatermark={isImageAlbum ? handleWatermarkExport : undefined}
        includesPurged={albumItems.some((item) => item.rawPurgedAt && (!exportItemIds || exportItemIds.includes(item.id)))}
        hdrReadyCount={isImageAlbum ? albumHdrReady ?? albumItems.filter((item) => item.hdr?.status === 'ready' && (!exportItemIds || exportItemIds.includes(item.id))).length : undefined}
        hdrChecking={hdrChecking}
      />
      {transferAction && (
        <AlbumTransferDialog
          projectId={projectId}
          projectName={projectName}
          mediaType={mediaType}
          projectType={sourceProjectType || projectType}
          initialAction={transferAction}
          items={hasSelection ? selectedItems : albumItems}
          useAllAlbumScope={!hasSelection && useAllScope}
          itemCount={hasSelection ? selectedItems.length : useAllScope ? total : albumItems.length}
          totalSize={!hasSelection && useAllScope ? totalSize : undefined}
          canMove={hasSelection}
          onClose={() => setTransferAction(null)}
          onDone={(_action, moved) => {
            setTransferAction(null);
            if (moved.length > 0) onAlbumItemsMoved?.(moved);
          }}
        />
      )}
      <TagDialog open={tagItem !== null} initialTags={tagItem?.tags || []} title={t('projectViewer.album.editTags')} description={tagItem ? albumFilename(tagItem) : undefined} onClose={() => setTagItem(null)} onSave={saveItemTags} autoSave />
      <AlbumBatchTagDialog open={batchTagOpen} targetCount={hasSelection ? selectedIds.length : total} isAllScope={!hasSelection} suggestions={tagCounts} onClose={() => setBatchTagOpen(false)} onApply={applyBatchTags} />
      {props.remix && (
        <RemixDialog
          open={remixItems !== null}
          projectId={projectId}
          items={remixItems || []}
          defaults={props.remix}
          onClose={() => setRemixItems(null)}
          onDrafted={(created) =>
            toast.success(t('v2.remix.drafted', { count: created }), props.onShowDrafts ? { action: { label: t('v2.remix.viewDrafts'), onClick: props.onShowDrafts } } : undefined)
          }
        />
      )}
      {canPurgeRaw && <PurgeRawDialog open={purgeOpen} projectId={projectId} scope={purgeScope} onClose={() => setPurgeOpen(false)} onPurged={handlePurged} />}
      <AutoTagDialog open={autoTagOpen} itemCount={hasSelection ? selectedIds.length : total} onClose={() => setAutoTagOpen(false)} onStart={startAlbumAutoTag} />
    </section>
  );
}
