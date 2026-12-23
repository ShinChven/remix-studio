import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';
import { deleteUnusedProjectAssets, fetchProject, fetchProjectAssets } from '../../api';
import { resourceRef } from '../../lib/resource-ref';
import { Button, Checkbox, Dialog, Icon, IconButton, Text } from '../../m3';
import type { ProjectAssetEntry, ProjectAssetKind, ProjectAssetSource } from '../../types';
import { Lightbox } from '../components/Lightbox';
import { formatBytes, uiLocale } from '../lib/format';
import { useAction } from '../lib/useAction';
import { useAsyncData } from '../lib/useAsyncData';
import { CARD_PAGE_SIZES, useListParams } from '../lib/useListParams';
import { useProjectLive } from '../lib/useProjectLive';
import { useSelection } from '../lib/useSelection';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { KindBadge } from '../ui/KindBadge';
import { SectionNav } from '../ui/ListBar';
import { ListPane } from '../ui/ListPane';
import { ListSearch } from '../ui/ListSearch';
import { Page, PageHeader } from '../ui/Page';
import { StatTile, StatusPill } from '../ui/Stat';
import { useToast } from '../ui/useToast';

type AssetTab = 'all' | 'in_use' | 'unused';
const TABS: readonly AssetTab[] = ['all', 'in_use', 'unused'];
const SOURCES: readonly ProjectAssetSource[] = ['album', 'workflow', 'jobs', 'trash'];
const KINDS: readonly ProjectAssetKind[] = ['image', 'video', 'audio', 'other'];

function kindIcon(kind: ProjectAssetKind): string {
  if (kind === 'image') return 'image';
  if (kind === 'video') return 'movie';
  if (kind === 'audio') return 'music_note';
  return 'description';
}

/**
 * Project Assets page (`/project/:id/assets`): replaces the technical
 * "Orphans" page with a unified storage view distinguishing `in_use`
 * (logically grouped) and `unused` (exact unreferenced S3 keys).
 */
export function ProjectAssets() {
  const { t } = useTranslation();
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const toast = useToast();
  const action = useAction();

  const list = useListParams({
    pageSize: 48,
    pageSizes: CARD_PAGE_SIZES,
    defaults: { tab: 'all', sort: 'size' },
  });
  const tab = list.oneOf('tab', TABS);
  const source = list.get('source') as ProjectAssetSource | '';
  const kind = list.get('kind') as ProjectAssetKind | '';
  const sort = list.oneOf('sort', ['size', 'newest', 'name'] as const);
  const size = list.pageSize === 'all' ? 200 : list.pageSize;

  const [refreshNonce, setRefreshNonce] = useState(0);
  // Set for the one load that follows Refresh or a delete; paging and filtering after it reuse the server's scan.
  const rescanNext = useRef(false);
  const [confirmKeys, setConfirmKeys] = useState<string[] | null>(null);
  const [detailItem, setDetailItem] = useState<ProjectAssetEntry | null>(null);
  const [lightbox, setLightbox] = useState<{ url: string; reference: string | null } | null>(null);
  const [staleHint, setStaleHint] = useState(false);

  const project = useAsyncData(() => fetchProject(id!), [id], { enabled: Boolean(id) });
  const assets = useAsyncData(
    () => {
      const refresh = rescanNext.current;
      rescanNext.current = false;
      return fetchProjectAssets(id!, {
        tab,
        source: tab === 'unused' ? undefined : source || undefined,
        kind: kind || undefined,
        q: list.q || undefined,
        sort,
        page: list.page,
        limit: size,
        refresh,
      });
    },
    [id, tab, source, kind, list.q, sort, list.page, size, refreshNonce],
    { enabled: Boolean(id) },
  );

  useProjectLive(id, (change) => {
    if (change.reason === 'assets.changed' || change.reason.startsWith('album.') || change.reason === 'workflow.updated' || change.reason === 'job.completed') {
      setStaleHint(true);
    }
  });

  const items = assets.data?.items ?? [];
  const summary = assets.data?.summary;
  const unusedItems = items.filter((item) => item.status === 'unused');
  const selection = useSelection(unusedItems, (item) => item.primaryKey, [id, tab, list.page, source, kind, list.q]);

  const forceRefresh = () => {
    setStaleHint(false);
    rescanNext.current = true;
    setRefreshNonce((n) => n + 1);
  };

  const totalBytes = summary?.totalBytes ?? 0;
  const pct = (bytes: number) => (totalBytes > 0 ? Math.max(0, Math.min(100, (bytes / totalBytes) * 100)) : 0);

  const confirmDelete = async () => {
    if (!id || !confirmKeys?.length) return;
    await action.run(
      async () => {
        const res = await deleteUnusedProjectAssets(id, confirmKeys);
        selection.clear();
        setStaleHint(false);
        rescanNext.current = true;
        setRefreshNonce((n) => n + 1);
        if (res.skippedReferencedKeys.length > 0) {
          toast.info(
            t('v2.projectAssets.deletedWithSkipped', {
              deleted: res.deletedKeys.length,
              skipped: res.skippedReferencedKeys.length,
              size: formatBytes(res.freedBytes),
            }),
          );
        } else {
          toast.success(
            t('v2.projectAssets.deletedSuccess', {
              count: res.deletedKeys.length,
              size: formatBytes(res.freedBytes),
            }),
          );
        }
      },
      { key: 'delete', rethrow: true },
    );
  };

  const jumpToSource = (item: ProjectAssetEntry) => {
    if (item.sources.includes('album')) navigate(`/project/${id}?tab=album`);
    else if (item.sources.includes('workflow')) navigate(`/project/${id}`);
    else if (item.sources.includes('trash')) navigate(`/trash?project=${encodeURIComponent(id ?? '')}`);
    else if (item.sources.includes('jobs')) navigate(`/project/${id}?tab=completed`);
  };

  const filterRow = (
    <div className="flex flex-wrap items-center gap-2 pt-1">
      {tab !== 'unused' && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            {SOURCES.map((s) => (
              <button
                key={s}
                type="button"
                className="v2-asset-chip m3-focus-ring"
                data-active={source === s ? '' : undefined}
                onClick={() => list.set({ source: source === s ? undefined : s })}
              >
                {t(`v2.projectAssets.sources.${s}`)}
              </button>
            ))}
          </div>
          <span className="v2-asset-divider w-px h-4 bg-outline-variant/60 mx-1" aria-hidden />
        </>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {KINDS.map((k) => (
          <button
            key={k}
            type="button"
            className="v2-asset-chip m3-focus-ring"
            data-active={kind === k ? '' : undefined}
            onClick={() => list.set({ kind: kind === k ? undefined : k })}
          >
            <Icon name={kindIcon(k)} size={14} />
            {t(`v2.projectAssets.kinds.${k}`)}
          </button>
        ))}
      </div>
    </div>
  );

  return (
    <Page density="compact">
      <PageHeader
        backLink={{ to: `/project/${id}`, label: project.data?.name || t('projectOrphans.backToProject') }}
        title={t('v2.projectAssets.title')}
        description={t('v2.projectAssets.description')}
      />

      <div className="v2-stat-grid mb-4">
        <StatTile icon="hard_drive" label={t('v2.projectAssets.totalStorage')} value={formatBytes(totalBytes)} tone="primary" />
        <StatTile icon="perm_media" label={t('v2.projectAssets.totalAssets')} value={(summary?.totalAssets ?? 0).toLocaleString(uiLocale())} tone="secondary" />
        <button
          type="button"
          className="v2-stat-grid__span-mobile text-start border-0 bg-transparent p-0 cursor-pointer"
          onClick={() => list.set({ tab: 'unused', source: undefined })}
        >
          <StatTile
            icon="cleaning_services"
            label={t('v2.projectAssets.reclaimable')}
            value={`${(summary?.unusedCount ?? 0).toLocaleString(uiLocale())} · ${formatBytes(summary?.unusedBytes ?? 0)}`}
            tone={(summary?.unusedCount ?? 0) > 0 ? 'warning' : 'success'}
          />
        </button>
      </div>

      {summary && totalBytes > 0 && (
        <div className="v2-asset-bar mb-6" aria-label={t('v2.projectAssets.storageBreakdown')}>
          <div className="v2-asset-bar__track">
            <span className="v2-asset-bar__seg" data-seg="album" style={{ width: `${pct(summary.bySourceBytes.album)}%` }} />
            <span className="v2-asset-bar__seg" data-seg="workflow" style={{ width: `${pct(summary.bySourceBytes.workflowAndJobs)}%` }} />
            <span className="v2-asset-bar__seg" data-seg="hdr" style={{ width: `${pct(summary.bySourceBytes.hdr)}%` }} />
            <span className="v2-asset-bar__seg" data-seg="trash" style={{ width: `${pct(summary.bySourceBytes.trash)}%` }} />
            <span className="v2-asset-bar__seg" data-seg="unused" style={{ width: `${pct(summary.unusedBytes)}%` }} />
          </div>
          <div className="v2-asset-bar__legend">
            <span><i data-seg="album" />{t('v2.projectAssets.sources.album')} {formatBytes(summary.bySourceBytes.album)}</span>
            <span><i data-seg="workflow" />{t('v2.projectAssets.sources.workflowAndJobs')} {formatBytes(summary.bySourceBytes.workflowAndJobs)}</span>
            {summary.bySourceBytes.hdr > 0 && <span><i data-seg="hdr" />HDR {formatBytes(summary.bySourceBytes.hdr)}</span>}
            {summary.bySourceBytes.trash > 0 && <span><i data-seg="trash" />{t('v2.projectAssets.sources.trash')} {formatBytes(summary.bySourceBytes.trash)}</span>}
            <span><i data-seg="unused" />{t('v2.projectAssets.tabs.unused')} {formatBytes(summary.unusedBytes)}</span>
          </div>
        </div>
      )}

      {staleHint && (
        <div className="v2-notes-conflict mb-4">
          <Icon name="sync" size={18} />
          <Text variant="body-small" className="flex-1">
            {t('v2.projectAssets.staleHint')}
          </Text>
          <Button variant="text" onClick={forceRefresh}>
            {t('projectOrphans.refresh')}
          </Button>
        </div>
      )}

      <ListPane
        label={t('v2.projectAssets.title')}
        lead={
          <SectionNav<AssetTab>
            scope="project-assets"
            label={t('v2.projectAssets.title')}
            value={tab}
            onChange={(next) => list.set({ tab: next, source: next === 'unused' ? undefined : source || undefined })}
            items={[
              { value: 'all', label: t('v2.projectAssets.tabs.all'), icon: 'apps', count: summary?.totalAssets ?? 0 },
              { value: 'in_use', label: t('v2.projectAssets.tabs.in_use'), icon: 'check_circle', count: summary?.inUseCount ?? 0 },
              { value: 'unused', label: t('v2.projectAssets.tabs.unused'), icon: 'cleaning_services', count: summary?.unusedCount ?? 0 },
            ]}
          />
        }
        fitKey={`${tab}:${source}:${kind}`}
        tools={
          <>
            <ListSearch value={list.q} onChange={list.setQuery} label={t('v2.projectAssets.searchPlaceholder')} />
            <IconButton icon="refresh" size="sm" label={t('projectOrphans.refresh')} tooltip disabled={assets.refreshing} onClick={forceRefresh} />
          </>
        }
        below={filterRow}
        menuItems={
          tab === 'unused' && unusedItems.length > 0
            ? [{ key: 'clear-page', icon: 'delete_sweep', label: t('v2.projectAssets.deleteVisible', { count: unusedItems.length }), danger: true, onSelect: () => setConfirmKeys(unusedItems.map((i) => i.primaryKey)) }]
            : []
        }
        loading={assets.loading}
        refreshing={assets.refreshing}
        error={assets.error}
        onRetry={forceRefresh}
        count={items.length}
        filtered={Boolean(list.q || source || kind)}
        onClearFilters={() => list.set({ q: undefined, source: undefined, kind: undefined })}
        empty={{
          icon: tab === 'unused' ? 'check_circle' : 'perm_media',
          shape: 'sunny',
          title: tab === 'unused' ? t('projectOrphans.cleanTitle') : t('v2.projectAssets.emptyTitle'),
          description: tab === 'unused' ? t('projectOrphans.cleanDesc') : t('v2.projectAssets.emptyDesc'),
        }}
        selection={tab === 'unused' ? selection : undefined}
        selectionActions={
          tab === 'unused'
            ? [{ key: 'delete', icon: 'delete', label: t('projectOrphans.deleteSelected', { count: selection.count }), danger: true, onClick: () => setConfirmKeys([...selection.selected]) }]
            : []
        }
        paging={{ page: list.page, pageSize: size, total: assets.data?.total ?? 0, pages: assets.data?.pages, onPageChange: list.setPage, onPageSizeChange: list.setPageSize, pageSizes: CARD_PAGE_SIZES }}
      >
        <div className="v2-orphan-grid v2-list-pane__grid">
          {items.map((item) => {
            const isUnused = item.status === 'unused';
            const isSelected = isUnused && selection.isSelected(item.primaryKey);
            return (
              <div key={item.id} className="v2-orphan-card v2-asset-card" data-selected={isSelected ? '' : undefined} data-unused={isUnused ? '' : undefined}>
                <button
                  type="button"
                  className="v2-orphan-card__media m3-focus-ring"
                  onClick={(event) => {
                    if (isUnused && (selection.selecting || event.shiftKey || event.metaKey || event.ctrlKey)) {
                      selection.toggle(item.primaryKey, event.shiftKey);
                    } else if (item.kind === 'image' && item.previewUrl) {
                      const albumItemId = item.links?.albumItemId;
                      setLightbox({ url: item.previewUrl, reference: albumItemId ? resourceRef.albumItem(id!, albumItemId) : null });
                    } else {
                      setDetailItem(item);
                    }
                  }}
                >
                  {item.kind === 'image' && item.previewUrl ? (
                    <img src={item.previewUrl} alt="" referrerPolicy="no-referrer" loading="lazy" decoding="async" />
                  ) : (
                    <div className="v2-asset-card__fallback">
                      <KindBadge kind={item.kind === 'other' ? 'text' : item.kind} size={44} />
                      <Icon name={kindIcon(item.kind)} size={18} className="text-on-surface-variant" />
                    </div>
                  )}
                  <span className="v2-orphan-card__scrim">
                    <Text as="span" variant="label-small" className="truncate">
                      {item.name}
                    </Text>
                    <Text as="span" variant="label-small" className="opacity-80">
                      {item.external ? t('v2.projectAssets.external') : formatBytes(item.totalSize)}
                      {item.variantKeys.length > 1 ? ` · ${item.variantKeys.length}` : ''}
                    </Text>
                  </span>
                </button>

                <div className="v2-asset-card__badges">
                  {isUnused ? (
                    <StatusPill tone="warning">{t('v2.projectAssets.tabs.unused')}</StatusPill>
                  ) : (
                    item.sources.slice(0, 2).map((s) => (
                      <StatusPill key={s} tone="primary">
                        {t(`v2.projectAssets.sources.${s}`)}
                      </StatusPill>
                    ))
                  )}
                </div>

                {isUnused && (
                  <span className="v2-orphan-card__check">
                    <Checkbox checked={isSelected} onChange={() => selection.toggle(item.primaryKey)} aria-label={item.name} />
                  </span>
                )}
                <span className="v2-orphan-card__open">
                  <IconButton icon="info" variant="tonal" label={t('v2.projectAssets.details')} tooltip size="xs" onClick={() => setDetailItem(item)} />
                </span>
              </div>
            );
          })}
        </div>
      </ListPane>

      <Dialog
        open={detailItem !== null}
        onClose={() => setDetailItem(null)}
        icon={detailItem ? kindIcon(detailItem.kind) : 'perm_media'}
        headline={detailItem?.name}
        maxWidth={560}
        actions={
          <>
            {detailItem && detailItem.status === 'in_use' && (
              <Button variant="tonal" icon="open_in_new" onClick={() => { jumpToSource(detailItem); setDetailItem(null); }}>
                {t('v2.projectAssets.openSource')}
              </Button>
            )}
            {detailItem && detailItem.status === 'unused' && (
              <Button variant="text" onClick={() => { setConfirmKeys([detailItem.primaryKey]); setDetailItem(null); }}>
                {t('projectViewer.common.delete')}
              </Button>
            )}
            {detailItem?.primaryUrl && (
              <Button variant="text" icon="open_in_new" href={detailItem.primaryUrl} target="_blank" rel="noreferrer">
                {t('projectViewer.album.openOriginal')}
              </Button>
            )}
            <Button variant="filled" onClick={() => setDetailItem(null)}>
              {t('projectViewer.common.close')}
            </Button>
          </>
        }
      >
        {detailItem && (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap gap-2">
              <StatusPill tone={detailItem.status === 'unused' ? 'warning' : 'primary'}>
                {t(`v2.projectAssets.tabs.${detailItem.status}`)}
              </StatusPill>
              {detailItem.external && <StatusPill>{t('v2.projectAssets.external')}</StatusPill>}
              {detailItem.sources.map((s) => (
                <StatusPill key={s}>{t(`v2.projectAssets.sources.${s}`)}</StatusPill>
              ))}
            </div>
            <Text variant="label-medium" className="text-on-surface-variant">
              {t('v2.projectAssets.variants')} ({detailItem.variantKeys.length})
            </Text>
            <div className="flex flex-col gap-1.5 max-h-64 overflow-y-auto">
              {detailItem.variantKeys.map((variant) => (
                <div key={variant.key} className="v2-kv">
                  <Text as="span" variant="label-small" className="text-on-surface-variant uppercase">
                    {variant.role} · {formatBytes(variant.size)}
                  </Text>
                  <code className="text-xs break-all select-all font-mono">{variant.key}</code>
                </div>
              ))}
            </div>
          </div>
        )}
      </Dialog>

      <ConfirmDialog
        open={confirmKeys !== null}
        tone="danger"
        title={t('projectOrphans.confirm.title')}
        message={t('projectOrphans.confirm.message', { count: confirmKeys?.length ?? 0 })}
        confirmLabel={t('projectOrphans.confirm.confirmText')}
        onClose={() => setConfirmKeys(null)}
        onConfirm={confirmDelete}
      />
      {lightbox && <Lightbox images={[lightbox.url]} references={[lightbox.reference]} startIndex={0} onClose={() => setLightbox(null)} />}
    </Page>
  );
}
