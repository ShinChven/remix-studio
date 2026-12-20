import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { deleteLibraryTrash, deleteTrashBatch, deleteTrashedProjects, deleteTrashPermanently, emptyLibraryTrash, emptyTrash, fetchLibraryTrash, fetchTrash, fetchTrashedProjects, imageDisplayUrl, moveLibraryItemsToTrash, moveToTrashBatch, restoreLibraryTrash, restoreTrashBatch, restoreTrashedProjects, restoreTrashItem } from '../../api';
import { Button, IconButton, MenuDivider, MenuGroup, MenuItem, TabGroup, TabPanel, usePrefersReducedMotion } from '../../m3';
import type { TrashedProject, TrashItem } from '../../types';
import { Lightbox } from '../components/Lightbox';
import { TrashGrid, type Leaving } from '../components/trash/TrashGrid';
import { TrashHero } from '../components/trash/TrashHero';
import { TrashItemDialog } from '../components/trash/TrashItemDialog';
import { TrashProjects } from '../components/trash/TrashProjects';
import { TRASH_SOURCE_ICONS, TrashTabs } from '../components/trash/TrashTabs';
import { groupItems, sortItems, TRASH_KINDS, TRASH_SORTS, TRASH_SOURCES, trashBlock, trashBytes, trashFilename, trashKey, trashKind, trashParentHref, type TrashGroup, type TrashKind, type TrashSort } from '../components/trash/trashMeta';
import { errorText } from '../lib/errors';
import { formatBytes } from '../lib/format';
import { useAsyncData } from '../lib/useAsyncData';
import { useCopy } from '../lib/useCopy';
import { pageOf, PAGE_SIZES, useListParams } from '../lib/useListParams';
import { useSelection } from '../lib/useSelection';
import { TILE_SIZES, useViewPref, type TileSize } from '../lib/viewPrefs';
import type { ActionMenuItem } from '../ui/ActionMenu';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { HoverMenuButton } from '../ui/HoverMenuButton';
import { SectionNav } from '../ui/ListBar';
import { ListPane } from '../ui/ListPane';
import { ListSearch } from '../ui/ListSearch';
import { Page } from '../ui/Page';
import { FilterChip } from '../ui/ResultFilters';
import { useToast } from '../ui/useToast';

type View = 'all' | TrashKind;
const VIEWS: View[] = ['all', ...TRASH_KINDS];
const VIEW_ICONS: Record<View, string> = { all: 'delete', image: 'image', video: 'movie', audio: 'music_note', text: 'notes' };
/** Long enough for the lift or the drop to read before the item is gone. */
const LEAVE_MS = 280;

type Pending = { kind: 'empty' } | { kind: 'restore-all' } | { kind: 'delete'; items: TrashItem[] } | { kind: 'delete-projects'; projects: TrashedProject[] };

/** Prompt, text, project, tags and file name, against every word of the search. */
function matches(item: TrashItem, query: string): boolean {
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const haystack = [item.title, item.prompt, item.textContent, item.projectName, item.format, trashFilename(item), ...(item.tags ?? [])].filter(Boolean).join('\n').toLocaleLowerCase();
  return words.every((word) => haystack.includes(word));
}

export function Trash() {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const toast = useToast();
  const navigate = useNavigate();
  const copyText = useCopy();
  const reducedMotion = usePrefersReducedMotion();

  // Filters, sort, paging and the open item live in the URL.
  const list = useListParams({ pageSize: 100, pageSizes: PAGE_SIZES, defaults: { kind: 'all', sort: 'recent' } });
  const { q, pageSize } = list;
  // Two bins: album items from projects, and items from libraries.
  const source = list.oneOf('from', TRASH_SOURCES);
  const fromLibraries = source === 'libraries';
  const k = (key: string) => trashKey(source, key);
  const view = list.oneOf('kind', VIEWS);
  const project = list.get('project') || null;
  const sort = list.oneOf('sort', Object.keys(TRASH_SORTS) as TrashSort[]);
  const openId = list.get('item') || null;
  const setProject = (id: string | null) => list.set({ project: id });
  const [tileSize, setTileSize] = useViewPref<TileSize>('v2.trash.tileSize', 'm', TILE_SIZES);

  // Both bins load at once: the header sums them and each tab tells what its bin holds.
  // The open one is filtered and paged here.
  const albumBin = useAsyncData(fetchTrash, []);
  const libraryBin = useAsyncData(fetchLibraryTrash, []);
  const bin = fromLibraries ? libraryBin : albumBin;
  const items = useMemo(() => bin.data ?? [], [bin.data]);
  // Whole projects wait in the projects bin beside the album items.
  const projectBin = useAsyncData(fetchTrashedProjects, []);
  const binnedProjects = useMemo(() => (fromLibraries ? [] : (projectBin.data ?? [])), [fromLibraries, projectBin.data]);
  const everyItem = useMemo(() => [...(albumBin.data ?? []), ...(libraryBin.data ?? [])], [albumBin.data, libraryBin.data]);
  const binnedById = useMemo(() => new Map(binnedProjects.map((entry) => [entry.id, entry])), [binnedProjects]);
  const shownProjects = useMemo(() => {
    const words = q.toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return binnedProjects.filter((entry) => (!project || entry.id === project) && words.every((word) => entry.name.toLocaleLowerCase().includes(word)));
  }, [binnedProjects, q, project]);
  const reload = () => {
    void bin.reload(true);
    if (!fromLibraries) void projectBin.reload(true);
  };

  const projects = useMemo(() => {
    const byId = new Map<string, { id: string; name: string; count: number; exists: boolean; binned?: boolean }>();
    for (const item of items) {
      const entry = byId.get(item.projectId) ?? { id: item.projectId, name: item.projectName, count: 0, exists: item.projectExists !== false, binned: item.projectInTrash };
      entry.count += 1;
      byId.set(item.projectId, entry);
    }
    return [...byId.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, lang));
  }, [items, lang]);
  const projectEntry = project ? projects.find((entry) => entry.id === project) : undefined;

  // Counts on the kind switcher follow the search and project.
  const scoped = useMemo(() => items.filter((item) => (!project || item.projectId === project) && matches(item, q)), [items, project, q]);
  const counts = useMemo(() => {
    const result: Record<View, number> = { all: scoped.length, image: 0, video: 0, audio: 0, text: 0 };
    for (const item of scoped) result[trashKind(item)] += 1;
    return result;
  }, [scoped]);
  const sorted = useMemo(() => sortItems(view === 'all' ? scoped : scoped.filter((item) => trashKind(item) === view), sort, lang), [scoped, view, sort, lang]);
  const { items: pageItems, page: currentPage, pages } = useMemo(() => pageOf(sorted, list.page, pageSize), [sorted, list.page, pageSize]);
  const groups = useMemo(() => groupItems(pageItems, sort, lang), [pageItems, sort, lang]);
  // A binned project's size already counts its own items in the bin.
  const totalBytes = useMemo(
    () => items.reduce((sum, item) => sum + (item.projectInTrash ? 0 : trashBytes(item)), 0) + binnedProjects.reduce((sum, entry) => sum + entry.totalSize, 0),
    [items, binnedProjects],
  );
  const shownBytes = useMemo(() => sorted.reduce((sum, item) => sum + trashBytes(item), 0), [sorted]);

  // Selection covers the items on the page; it clears whenever the list changes.
  const selection = useSelection(pageItems, (item) => item.id, [q, view, project, sort, currentPage, pageSize]);
  const selectedItems = selection.items;

  const toggleGroup = (group: TrashGroup) => {
    const ids = group.items.map((item) => item.id);
    if (ids.every((id) => selection.isSelected(id))) selection.remove(ids);
    else selection.add(ids);
  };

  // The open item, and the pictures in the lightbox.
  const openItem = openId ? (items.find((item) => item.id === openId) ?? null) : null;
  const openDetails = (item: TrashItem) => list.set({ item: item.id }, { keepPage: true, replace: !!openId });
  const closeDetails = () => list.set({ item: null }, { keepPage: true, replace: true });
  const [lightbox, setLightbox] = useState<{ ids: string[]; index: number } | null>(null);
  const lightboxIndex = useRef(0);
  const itemsById = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
  const lightboxItems = lightbox ? lightbox.ids.map((id) => itemsById.get(id)).filter((item): item is TrashItem => item !== undefined) : [];

  const open = (item: TrashItem) => {
    if (trashKind(item) !== 'image') {
      openDetails(item);
      return;
    }
    const ids = sorted.filter((other) => trashKind(other) === 'image').map((other) => other.id);
    const index = Math.max(0, ids.indexOf(item.id));
    lightboxIndex.current = index;
    setLightbox({ ids, index });
  };

  // Restored items lift out of the grid and deleted ones drop, then they are gone.
  const [leaving, setLeaving] = useState<Map<string, Leaving>>(new Map());
  const leave = (ids: string[], how: Leaving) => {
    const gone = new Set(ids);
    // The open item steps to its neighbour; the lightbox keeps its place.
    if (openId && gone.has(openId)) {
      const at = sorted.findIndex((item) => item.id === openId);
      const neighbour = sorted.slice(at + 1).find((item) => !gone.has(item.id)) ?? sorted.slice(0, Math.max(0, at)).reverse().find((item) => !gone.has(item.id));
      list.set({ item: neighbour?.id ?? null }, { keepPage: true, replace: true });
    }
    setLightbox((current) => {
      if (!current || !current.ids.some((id) => gone.has(id))) return current;
      const before = current.ids.slice(0, lightboxIndex.current).filter((id) => gone.has(id)).length;
      const ids = current.ids.filter((id) => !gone.has(id));
      if (!ids.length) return null;
      const index = Math.min(ids.length - 1, lightboxIndex.current - before);
      lightboxIndex.current = index;
      return { ids, index };
    });
    setLeaving((current) => {
      const next = new Map(current);
      for (const id of ids) next.set(id, how);
      return next;
    });
    window.setTimeout(
      () => {
        bin.setData((current) => current?.filter((item) => !gone.has(item.id)));
        setLeaving((current) => {
          const next = new Map(current);
          for (const id of ids) next.delete(id);
          return next;
        });
        selection.remove(ids);
      },
      reducedMotion ? 0 : LEAVE_MS,
    );
  };

  // Projects lift out or drop away the same way, then leave the list.
  const [projectsLeaving, setProjectsLeaving] = useState<Map<string, Leaving>>(new Map());
  const leaveProjects = (ids: string[], how: Leaving, then?: () => void) => {
    const gone = new Set(ids);
    setProjectsLeaving((current) => {
      const next = new Map(current);
      for (const id of ids) next.set(id, how);
      return next;
    });
    window.setTimeout(
      () => {
        projectBin.setData((current) => current?.filter((entry) => !gone.has(entry.id)));
        setProjectsLeaving((current) => {
          const next = new Map(current);
          for (const id of ids) next.delete(id);
          return next;
        });
        then?.();
      },
      reducedMotion ? 0 : LEAVE_MS,
    );
  };

  const fail = (err: unknown, key: string) => toast.error(errorText(err, t(key)));

  const restoreProjects = async (targets: TrashedProject[]) => {
    const ids = targets.filter((entry) => !projectsLeaving.has(entry.id)).map((entry) => entry.id);
    if (!ids.length) return;
    try {
      await restoreTrashedProjects(ids);
    } catch (err) {
      fail(err, 'v2.trash.restoreFailed');
      reload();
      return;
    }
    // Their own items in the bin can go back now.
    const restored = new Set(ids);
    albumBin.setData((current) => current?.map((item) => (restored.has(item.projectId) ? { ...item, projectInTrash: undefined } : item)));
    leaveProjects(ids, 'restore');
    const first = targets[0];
    toast.success(
      targets.length === 1 ? t('v2.trash.projects.restoredOne', { name: first.name }) : t('v2.trash.projects.restored', { count: targets.length }),
      targets.length === 1 ? { action: { label: t('v2.trash.projects.open'), onClick: () => navigate(`/project/${first.id}`) } } : undefined,
    );
  };

  const deleteProjectsForever = async (targets: TrashedProject[]) => {
    const ids = targets.map((entry) => entry.id);
    try {
      await deleteTrashedProjects(ids);
    } catch (err) {
      fail(err, 'v2.trash.deleteFailed');
      reload();
      return;
    }
    // Their items in the bin went with them.
    const gone = new Set(ids);
    leaveProjects(ids, 'delete', () => albumBin.setData((current) => current?.filter((item) => !gone.has(item.projectId))));
    if (project && gone.has(project)) setProject(null);
    toast.success(t('v2.trash.projects.deleted', { count: ids.length, size: formatBytes(targets.reduce((sum, entry) => sum + entry.totalSize, 0)) }));
  };

  const copy = (text: string) => void copyText(text, t('v2.trash.copied'));

  /** Puts restored items back in the bin, project by project. */
  const undoRestore = async (restored: TrashItem[]) => {
    const byProject = new Map<string, string[]>();
    for (const item of restored) byProject.set(item.projectId, [...(byProject.get(item.projectId) ?? []), item.id]);
    try {
      for (const [parentId, ids] of byProject) await (fromLibraries ? moveLibraryItemsToTrash(parentId, ids) : moveToTrashBatch(parentId, ids));
      toast.success(t('v2.trash.undone', { count: restored.length }));
    } catch (err) {
      fail(err, 'v2.trash.undoFailed');
    }
    reload();
  };

  /** Why some of these items stay: their project is gone, or is in the bin itself. */
  const skippedNote = (targets: TrashItem[]) => {
    const gone = targets.filter((item) => trashBlock(item) === 'gone').length;
    const binned = targets.filter((item) => trashBlock(item) === 'binned').length;
    return [gone ? t(k('skipped'), { count: gone }) : '', binned ? t('v2.trash.skippedBinned', { count: binned }) : ''].filter(Boolean).join(' · ');
  };

  const restore = async (targets: TrashItem[], { projectsRestored = false } = {}) => {
    const restorable = targets.filter((item) => (trashBlock(item) === null || (projectsRestored && trashBlock(item) === 'binned')) && !leaving.has(item.id));
    const skipped = targets.filter((item) => !restorable.includes(item));
    if (!restorable.length) {
      toast.info(targets.every((item) => trashBlock(item) === 'binned') ? t('v2.trash.cantRestoreBinned', { count: targets.length }) : t(k('cantRestore'), { count: targets.length }));
      return;
    }
    try {
      if (fromLibraries) await restoreLibraryTrash(restorable.map((item) => item.id));
      else if (restorable.length === 1) await restoreTrashItem(restorable[0].id);
      else await restoreTrashBatch(restorable.map((item) => item.id));
    } catch (err) {
      fail(err, 'v2.trash.restoreFailed');
      reload();
      return;
    }
    leave(
      restorable.map((item) => item.id),
      'restore',
    );
    const message = restorable.length === 1 ? t('v2.trash.restoredTo', { project: restorable[0].projectName }) : t('v2.trash.restored', { count: restorable.length });
    const note = skippedNote(skipped);
    toast.success(note ? `${message} · ${note}` : message, { action: { label: t('v2.trash.undo'), onClick: () => void undoRestore(restorable) } });
  };

  const deleteForever = async (targets: TrashItem[]) => {
    const ids = targets.map((item) => item.id);
    try {
      if (fromLibraries) await deleteLibraryTrash(ids);
      else if (ids.length === 1) await deleteTrashPermanently(ids[0]);
      else await deleteTrashBatch(ids);
    } catch (err) {
      fail(err, 'v2.trash.deleteFailed');
      reload();
      return;
    }
    leave(ids, 'delete');
    toast.success(t('v2.trash.deleted', { count: ids.length, size: formatBytes(targets.reduce((sum, item) => sum + trashBytes(item), 0)) }));
  };

  const emptyAll = async () => {
    try {
      await (fromLibraries ? emptyLibraryTrash() : emptyTrash());
    } catch (err) {
      fail(err, 'v2.trash.emptyFailed');
      reload();
      return;
    }
    leave(
      items.map((item) => item.id),
      'delete',
    );
    if (binnedProjects.length) leaveProjects(binnedProjects.map((entry) => entry.id), 'delete');
    toast.success(t(k('emptied'), { size: formatBytes(totalBytes) }));
  };

  const restorableCount = items.filter((item) => trashBlock(item) === null).length;
  // Restoring everything brings the binned projects back first, and with them their items.
  const restoreAllCount = items.filter((item) => trashBlock(item) !== 'gone').length;
  const hasBinned = binnedProjects.length > 0;

  const restoreAll = async () => {
    if (hasBinned) {
      await restoreProjects(binnedProjects);
      await restore(items, { projectsRestored: true });
    } else {
      await restore(items);
    }
  };

  const itemMenu = (item: TrashItem): ActionMenuItem[] => {
    const block = trashBlock(item);
    const orphan = block === 'gone';
    const binnedProject = block === 'binned' ? binnedById.get(item.projectId) : undefined;
    const kind = trashKind(item);
    return [
      { key: 'details', icon: 'info', label: t('v2.project.details'), onSelect: () => openDetails(item) },
      { key: 'select', icon: selection.isSelected(item.id) ? 'check_box' : 'check_box_outline_blank', label: t('v2.project.select'), type: 'checkbox', checked: selection.isSelected(item.id), onSelect: () => selection.toggle(item.id) },
      { key: 'restore', icon: 'restore', label: orphan ? t(k('orphanShort')) : block === 'binned' ? t('v2.trash.binnedShort') : t('v2.trash.restore'), disabled: block !== null, divider: true, onSelect: () => void restore([item]) },
      { key: 'restore-project', icon: 'drive_folder_upload', label: t('v2.trash.projects.restoreProject'), hidden: !binnedProject, onSelect: () => binnedProject && void restoreProjects([binnedProject]) },
      { key: 'project', icon: fromLibraries ? 'photo_library' : 'folder_open', label: t(k('openProject')), hidden: block !== null, href: trashParentHref(item) },
      { key: 'filter', icon: 'filter_list', label: t(k('onlyThisProject')), hidden: project === item.projectId, onSelect: () => setProject(item.projectId) },
      { key: 'original', icon: 'open_in_new', label: t('projectViewer.album.openOriginal'), hidden: kind === 'text', href: imageDisplayUrl(item.imageUrl), target: '_blank' },
      { key: 'copy', icon: 'content_copy', label: kind === 'text' ? t('v2.trash.copyText') : t('v2.trash.copyPrompt'), hidden: !(item.textContent || item.prompt), onSelect: () => copy(kind === 'text' ? item.textContent || item.prompt : item.prompt) },
      { key: 'delete', icon: 'delete_forever', label: t('v2.trash.deleteForever'), danger: true, divider: true, onSelect: () => setPending({ kind: 'delete', items: [item] }) },
    ];
  };

  const [pending, setPending] = useState<Pending | null>(null);
  const pendingCopy = (() => {
    if (!pending) return null;
    if (pending.kind === 'empty')
      return {
        tone: 'danger' as const,
        icon: 'delete_sweep',
        title: t(k('confirmEmptyTitle')),
        message: hasBinned
          ? t('v2.trash.projects.confirmEmptyMessage', { count: binnedProjects.length, items: t('v2.trash.projects.items', { count: items.filter((item) => !item.projectInTrash).length }), size: formatBytes(totalBytes) })
          : t('v2.trash.confirmEmptyMessage', { count: items.length, size: formatBytes(totalBytes) }),
        confirm: t('v2.trash.emptyBin'),
      };
    if (pending.kind === 'restore-all') {
      const skipped = items.length - restoreAllCount;
      return {
        tone: 'default' as const,
        icon: 'restore',
        title: t('v2.trash.confirmRestoreAllTitle'),
        message: [
          hasBinned ? t('v2.trash.projects.confirmRestoreAllMessage', { count: binnedProjects.length }) : '',
          restoreAllCount ? t(k('confirmRestoreAllMessage'), { count: restoreAllCount }) : '',
          skipped ? t(k('skipped'), { count: skipped }) : '',
        ]
          .filter(Boolean)
          .join(' · '),
        confirm: t('v2.trash.restoreAll'),
      };
    }
    if (pending.kind === 'delete-projects') {
      const size = formatBytes(pending.projects.reduce((sum, entry) => sum + entry.totalSize, 0));
      return {
        tone: 'danger' as const,
        icon: 'delete_forever',
        title: pending.projects.length === 1 ? t('v2.trash.projects.confirmDeleteOneTitle', { name: pending.projects[0].name }) : t('v2.trash.projects.confirmDeleteTitle', { count: pending.projects.length }),
        message: t('v2.trash.projects.confirmDeleteMessage', { count: pending.projects.length, size }),
        confirm: t('v2.trash.deleteForever'),
      };
    }
    const size = formatBytes(pending.items.reduce((sum, item) => sum + trashBytes(item), 0));
    return {
      tone: 'danger' as const,
      icon: 'delete_forever',
      title: t('v2.trash.confirmDeleteTitle', { count: pending.items.length }),
      message: t('v2.trash.confirmDeleteMessage', { count: pending.items.length, size }),
      confirm: t('v2.trash.deleteForever'),
    };
  })();
  const confirmPending = async () => {
    if (!pending) return;
    if (pending.kind === 'empty') await emptyAll();
    else if (pending.kind === 'restore-all') await restoreAll();
    else if (pending.kind === 'delete-projects') await deleteProjectsForever(pending.projects);
    else await deleteForever(pending.items);
  };

  const filtered = Boolean(q) || Boolean(project) || view !== 'all';
  const clearFilters = () => list.set({ q: null, project: null, kind: null });

  const nav = (
    <SectionNav<View>
      scope="trash"
      label={t('v2.trash.sections')}
      value={view}
      onChange={(next) => list.set({ kind: next })}
      items={VIEWS.filter((value) => value === 'all' || value === view || counts[value] > 0).map((value) => ({ value, label: t(`v2.trash.kinds.${value}`), icon: VIEW_ICONS[value], count: counts[value] }))}
    />
  );

  const tools = (
    <>
      <ListSearch value={q} onChange={list.setQuery} label={t('v2.trash.search')} />
      {projects.length > 1 && (
        <HoverMenuButton
          placement="bottom-end"
          aria-label={t(k('project'))}
          trigger={(p) => <IconButton {...p} icon={TRASH_SOURCE_ICONS[source]} size="sm" variant={project ? 'tonal' : 'standard'} label={t(k('project'))} />}
        >
          <MenuItem type="radio" icon="folder_copy" checked={!project} onSelect={() => setProject(null)} trailingText={String(items.length)}>
            {t(k('allProjects'))}
          </MenuItem>
          <MenuDivider />
          {projects.map((entry) => (
            <MenuItem key={entry.id} type="radio" icon={fromLibraries ? 'photo_library' : !entry.exists ? 'folder_off' : entry.binned ? 'folder_delete' : 'folder'} checked={project === entry.id} onSelect={() => setProject(entry.id)} trailingText={String(entry.count)}>
              {entry.name}
            </MenuItem>
          ))}
        </HoverMenuButton>
      )}
      <HoverMenuButton placement="bottom-end" aria-label={t('v2.trash.viewOptions')} trigger={(p) => <IconButton {...p} icon="tune" size="sm" label={t('v2.trash.viewOptions')} />}>
        <MenuGroup label={t('v2.project.sort')}>
          {(Object.keys(TRASH_SORTS) as TrashSort[]).map((value) => (
            <MenuItem key={value} type="radio" icon={TRASH_SORTS[value].icon} checked={sort === value} onSelect={() => list.set({ sort: value })}>
              {t(k(`sorts.${value}`))}
            </MenuItem>
          ))}
        </MenuGroup>
        <MenuDivider />
        <MenuGroup label={t('v2.library.tileSize')}>
          {TILE_SIZES.map((value) => (
            <MenuItem key={value} type="radio" checked={tileSize === value} onSelect={() => setTileSize(value)}>
              {t(`v2.library.size.${value}`)}
            </MenuItem>
          ))}
        </MenuGroup>
      </HoverMenuButton>
    </>
  );

  const chips = (q || project) && (
    <>
      {q && <FilterChip label={`“${q}”`} removeLabel={t('v2.trash.clearSearch')} onRemove={() => list.setQuery('')} />}
      {project && <FilterChip label={projectEntry?.name ?? binnedById.get(project)?.name ?? project} removeLabel={t(k('allProjects'))} onRemove={() => setProject(null)} />}
      <Button variant="text" size="xs" onClick={clearFilters}>
        {t('v2.common.clearFilters')}
      </Button>
    </>
  );

  const selectedBlocked = selectedItems.filter((item) => trashBlock(item) !== null);
  const selectedNote = skippedNote(selectedBlocked);

  const projectMenu = (entry: TrashedProject): ActionMenuItem[] => [
    { key: 'restore', icon: 'restore', label: t('v2.trash.projects.restoreProject'), onSelect: () => void restoreProjects([entry]) },
    { key: 'items', icon: 'filter_list', label: t('v2.trash.projects.showItems', { count: entry.trashItemCount }), hidden: entry.trashItemCount === 0 || project === entry.id, onSelect: () => setProject(entry.id) },
    { key: 'delete', icon: 'delete_forever', label: t('v2.trash.deleteForever'), danger: true, divider: true, onSelect: () => setPending({ kind: 'delete-projects', projects: [entry] }) },
  ];

  // Deleted projects lead the first page of everything in the projects bin.
  const projectRun = !fromLibraries && view === 'all' && currentPage === 1 ? shownProjects : [];
  const canRestoreAll = restorableCount > 0 || hasBinned;
  const binActions = (items.length > 0 || hasBinned) && (
    <>
      <Button className="v2-trash-tabs__wide" variant="tonal" size="sm" icon="restore" disabled={!canRestoreAll} onClick={() => setPending({ kind: 'restore-all' })}>
        {t('v2.trash.restoreAll')}
      </Button>
      <Button className="v2-trash-tabs__wide v2-button-danger" variant="tonal" size="sm" icon="delete_sweep" onClick={() => setPending({ kind: 'empty' })}>
        {t('v2.trash.emptyBin')}
      </Button>
      <IconButton className="v2-trash-tabs__narrow" icon="restore" size="sm" variant="tonal" label={t('v2.trash.restoreAll')} tooltip disabled={!canRestoreAll} onClick={() => setPending({ kind: 'restore-all' })} />
      <IconButton className="v2-trash-tabs__narrow v2-button-danger" icon="delete_sweep" size="sm" label={t('v2.trash.emptyBin')} tooltip onClick={() => setPending({ kind: 'empty' })} />
    </>
  );

  return (
    <Page className="v2-trash" density="compact">
      <TrashHero items={everyItem} projects={projectBin.data ?? []} />

      <TabGroup value={source}>
        <ListPane
          className="v2-trash-pane"
          label={t('trash.title')}
          panel={(content) => (
            <TabPanel value={source} className="v2-list-pane__panel" tabIndex={-1}>
              {content}
            </TabPanel>
          )}
          top={
            <TrashTabs
              value={source}
              onChange={(next) => list.set({ from: next === 'projects' ? null : next, project: null, item: null, kind: null })}
              counts={{
                projects: albumBin.data ? albumBin.data.length + (projectBin.data?.length ?? 0) : null,
                libraries: libraryBin.data ? libraryBin.data.length : null,
              }}
              actions={binActions}
            />
          }
          lead={nav}
          fitKey={view}
          summary={sorted.length > 0 && `${t('v2.project.itemCount', { count: sorted.length })} · ${formatBytes(shownBytes)}`}
          tools={tools}
          below={chips || undefined}
          menuItems={[{ key: 'refresh', icon: 'refresh', label: t('v2.trash.refresh'), onSelect: reload }]}
          loading={bin.loading}
          refreshing={bin.refreshing}
          error={bin.error ? errorText(bin.error, t('v2.trash.loadFailed')) : null}
          onRetry={() => void bin.reload()}
          count={pageItems.length + projectRun.length}
          selectableCount={pageItems.length}
          filtered={filtered && (items.length > 0 || hasBinned)}
          onClearFilters={clearFilters}
          noMatches={{ title: t('v2.trash.noMatches'), description: t(k('noMatchesHint')) }}
          empty={{ shape: 'ghostish', icon: 'delete', title: t('v2.trash.emptyTitle'), description: t(k('emptyDescription')) }}
          selection={selection}
          selectionActions={[
            {
              key: 'restore',
              icon: 'restore',
              label: selectedNote ? `${t('v2.trash.restore')} · ${selectedNote}` : t('v2.trash.restore'),
              disabled: selectedBlocked.length === selectedItems.length,
              onClick: () => void restore(selectedItems),
            },
            { key: 'delete', icon: 'delete_forever', label: t('v2.trash.deleteForever'), danger: true, onClick: () => setPending({ kind: 'delete', items: selectedItems }) },
          ]}
          paging={{ page: currentPage, pageSize, total: sorted.length, pages, onPageChange: list.setPage, onPageSizeChange: list.setPageSize }}
        >
          <TrashGrid
            groups={groups}
            selectedIds={selection.selected}
            size={tileSize}
            showProject={sort !== 'project'}
            leaving={leaving}
            menuItems={itemMenu}
            onOpen={open}
            onToggle={(item, range) => selection.toggle(item.id, range)}
            onToggleGroup={toggleGroup}
            onRestore={(item) => void restore([item])}
            onDelete={(item) => setPending({ kind: 'delete', items: [item] })}
            onProjectClick={(projectId) => setProject(projectId === project ? null : projectId)}
            lead={
              <TrashProjects
                projects={projectRun}
                size={tileSize}
                leaving={projectsLeaving}
                menuItems={projectMenu}
                onRestore={(entry) => void restoreProjects([entry])}
                onDelete={(entry) => setPending({ kind: 'delete-projects', projects: [entry] })}
                onShowItems={(entry) => setProject(entry.id)}
              />
            }
          />
        </ListPane>
      </TabGroup>

      <TrashItemDialog
        item={openItem}
        items={sorted}
        onNavigate={(item) => list.set({ item: item.id }, { keepPage: true, replace: true })}
        onClose={closeDetails}
        onRestore={(item) => void restore([item])}
        onDelete={(item) => setPending({ kind: 'delete', items: [item] })}
        onCopy={copy}
        onProjectClick={(projectId) => list.set({ project: projectId, item: null })}
      />

      {lightbox && lightboxItems.length > 0 && (
        <Lightbox
          images={lightboxItems.map((item) => imageDisplayUrl(item.optimizedUrl || item.imageUrl))}
          startIndex={lightbox.index}
          onClose={() => setLightbox(null)}
          onIndexChange={(index) => {
            lightboxIndex.current = index;
            const item = lightboxItems[index];
            if (item) document.getElementById(`trash-item-${item.id}`)?.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center' });
          }}
          onReuse={(index) => lightboxItems[index] && void restore([lightboxItems[index]])}
          onDelete={(index) => lightboxItems[index] && setPending({ kind: 'delete', items: [lightboxItems[index]] })}
          reuseAction={{ icon: 'restore', label: t('v2.trash.restore') }}
          deleteAction={{ icon: 'delete_forever', label: t('v2.trash.deleteForever') }}
        />
      )}

      <ConfirmDialog
        open={pending !== null}
        tone={pendingCopy?.tone}
        icon={pendingCopy?.icon}
        title={pendingCopy?.title ?? ''}
        message={pendingCopy?.message}
        confirmLabel={pendingCopy?.confirm}
        onClose={() => setPending(null)}
        onConfirm={confirmPending}
      />
    </Page>
  );
}
