import { useTranslation } from 'react-i18next';
import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { fetchPostWatermarkSettings, fetchProject, fetchProjectAlbum, imageDisplayUrl, startAlbumExport, updatePostWatermarkSettings, type AlbumExportVersion, type PostWatermarkSettings } from '../../api';
import { projectMediaType } from '../../lib/project-media';
import { Button, Icon, TextField } from '../../m3';
import type { AlbumItem, Project } from '../../types';
import { DEFAULT_WATERMARK_SETTINGS, WatermarkSettingsPanel } from '../components/WatermarkSettingsPanel';
import { EmptyState, LoadingState, Page, PageHeader, Section } from '../ui/Page';
import { StatusPill } from '../ui/Stat';
import { ThumbTile } from '../ui/ThumbTile';
import { Segmented } from '../ui/Toolbar';
import { useToast } from '../ui/useToast';
import { errorText } from '../lib/errors';
import { formatBytes } from '../lib/format';
import { useGoBackTo } from '../lib/returnAddress';

type LocationState = { itemIds?: string[]; packageName?: string; exportVersion?: AlbumExportVersion };

const defaultPackageName = (projectName?: string) => `${(projectName || 'Album').replace(/[^a-zA-Z0-9-_]/g, '_')}_watermark.zip`;
const albumFilename = (item: AlbumItem) => decodeURIComponent((item.imageUrl || '').split('?')[0].split('/').pop() || '') || item.id;
const formatSize = (bytes?: number) => (!bytes || bytes <= 0 ? null : formatBytes(bytes));

/** Album items a watermark export covers: from navigation state, a session scope key, or `ids`. */
export function readScopedItemIds(searchParams: URLSearchParams, state: LocationState | null): string[] | undefined {
  if (Array.isArray(state?.itemIds)) return state.itemIds;
  const scopeKey = searchParams.get('scopeKey');
  if (scopeKey) {
    try {
      const parsed = JSON.parse(sessionStorage.getItem(scopeKey) || 'null');
      if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) return parsed;
    } catch {
      return undefined;
    }
  }
  const ids = searchParams.get('ids');
  return ids ? ids.split(',').map((x) => x.trim()).filter(Boolean) : undefined;
}

export function ExportWatermark() {
  const { t } = useTranslation();
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const goBackTo = useGoBackTo();
  const toast = useToast();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const state = location.state as LocationState | null;
  const scoped = useMemo(() => readScopedItemIds(searchParams, state), [state, searchParams]);
  const [project, setProject] = useState<Project | null>(null);
  const [albumItems, setAlbumItems] = useState<AlbumItem[]>([]);
  const [watermark, setWatermark] = useState<PostWatermarkSettings>(DEFAULT_WATERMARK_SETTINGS);
  const [packageName, setPackageName] = useState(() => state?.packageName || searchParams.get('name') || '');
  const [version, setVersion] = useState<AlbumExportVersion>(() => ((state?.exportVersion || searchParams.get('version')) === 'optimized' ? 'optimized' : 'raw'));
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [savingWatermark, setSavingWatermark] = useState(false);
  const back = id ? `/project/${id}?tab=album` : '/projects';

  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const [proj, album, settings] = await Promise.all([
          fetchProject(id),
          fetchProjectAlbum(id, { limit: 999999, sort: 'newest' }),
          fetchPostWatermarkSettings().catch((error) => {
            console.warn('Failed to load watermark settings', error);
            toast.error(t('v2.watermark.settingsLoadFailed'));
            return DEFAULT_WATERMARK_SETTINGS;
          }),
        ]);
        if (cancelled) return;
        setProject(proj);
        setAlbumItems(album.items);
        setWatermark({ ...DEFAULT_WATERMARK_SETTINGS, ...settings });
        setPackageName((current) => current || defaultPackageName(proj.name));
      } catch (error) {
        if (!cancelled) {
          toast.error(errorText(error, t('v2.watermark.exportLoadFailed')));
          goBackTo(back);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, goBackTo]);

  const items = useMemo(() => {
    if (!scoped) return albumItems;
    const set = new Set(scoped);
    return albumItems.filter((item) => set.has(item.id));
  }, [albumItems, scoped]);
  const sampleUrl = items[0]?.optimizedUrl || items[0]?.thumbnailUrl || items[0]?.imageUrl;
  const size = items.reduce((sum, item) => sum + ((version === 'optimized' ? item.optimizedSize || item.size : item.size) || 0), 0);
  const isImageProject = project ? projectMediaType(project) === 'image' : false;
  const canExport = Boolean(id && packageName.trim() && items.length > 0 && !submitting && isImageProject);

  const start = async () => {
    if (!id || !canExport) return;
    setSubmitting(true);
    setSavingWatermark(true);
    try {
      await updatePostWatermarkSettings(watermark);
      setSavingWatermark(false);
      await startAlbumExport(id, scoped, packageName, version, { watermarkSettings: watermark });
      toast.success(t('v2.watermark.exportQueued'));
      navigate('/exports');
    } catch (error) {
      toast.error(errorText(error, t('v2.watermark.exportFailed')));
    } finally {
      setSavingWatermark(false);
      setSubmitting(false);
    }
  };

  if (loading) return <LoadingState label={t('projectViewer.common.loading')} minHeight={400} />;
  if (!project || !isImageProject) {
    return (
      <Page>
        <PageHeader title={t('v2.watermark.exportTitle')} description={t('v2.watermark.imageProjectsOnly')} backLink={{ to: back, label: t('v2.watermark.backToProject') }} />
      </Page>
    );
  }

  return (
    <Page density="compact">
      <PageHeader
        title={t('v2.watermark.exportTitle')}
        description={
          t('v2.watermark.exportDescription', { name: project.name })
        }
        backLink={{ to: back, label: t('v2.watermark.backToProject') }}
        actions={
          <>
            <Button variant="text" disabled={submitting} onClick={() => goBackTo(back)}>
              {t('projectViewer.common.cancel')}
            </Button>
            <Button variant="filled" icon="download" loading={submitting} disabled={!canExport} onClick={() => void start()} emphasized>
              {submitting ? t('v2.watermark.queueing') : t('v2.watermark.startExport')}
            </Button>
          </>
        }
      />
      <div className="flex flex-col gap-5">
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center">
          <TextField variant="outlined" label={t('v2.watermark.packageName')} leadingIcon="folder_zip" value={packageName} onValueChange={setPackageName} fullWidth />
          <Segmented<AlbumExportVersion>
            aria-label={t('v2.watermark.version')}
            value={version}
            onChange={setVersion}
            options={[
              { value: 'raw', label: t('v2.watermark.raw'), icon: 'image' },
              { value: 'optimized', label: t('v2.watermark.optimized'), icon: 'auto_awesome' },
            ]}
          />
        </div>
        <WatermarkSettingsPanel
          settings={watermark}
          sampleUrl={sampleUrl}
          isSaving={savingWatermark}
          onChange={setWatermark}
          title={t('v2.watermark.exportSettingsTitle')}
          description={t('v2.watermark.exportSettingsDescription')}
          statusText={t('v2.watermark.exportStatus')}
        />
        <Section
          variant="card"
          icon={<Icon name="inventory_2" />}
          title={
            <span className="inline-flex items-center gap-2">
              {t('v2.watermark.images')} <StatusPill>{items.length}</StatusPill>
            </span>
          }
          actions={
            <StatusPill tone="secondary">
              {scoped ? t('v2.watermark.selectedScope') : t('v2.watermark.fullAlbum')}
              {size ? ` - ${formatSize(size)}` : ''}
            </StatusPill>
          }
        >
          {items.length > 0 ? (
            <div className="v2-thumb-grid">
              {items.map((item, index) => {
                const thumb = item.thumbnailUrl || item.optimizedUrl || item.imageUrl;
                return (
                  <ThumbTile
                    key={item.id}
                    src={thumb ? imageDisplayUrl(thumb) : null}
                    badge={`#${(index + 1).toString().padStart(2, '0')}`}
                    title={albumFilename(item)}
                    meta={item.aspectRatio || item.format || t('projectViewer.common.imageShort')}
                    trailing={formatSize(version === 'optimized' ? item.optimizedSize || item.size : item.size)}
                  />
                );
              })}
            </div>
          ) : (
            <EmptyState size="inline" icon="image" title={t('v2.watermark.noImages')} />
          )}
        </Section>
      </div>
    </Page>
  );
}
