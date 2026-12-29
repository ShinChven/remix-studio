import { useTranslation } from 'react-i18next';
import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { fetchPostWatermarkSettings, fetchProject, fetchProjectAlbum, imageDisplayUrl, startAlbumExport, updatePostWatermarkSettings, type AlbumExportVersion, type PostWatermarkSettings } from '../../api';
import { isWatermarkableAlbumItem, projectMediaType } from '../../lib/project-media';
import { Button, Icon, Switch, Text, TextField } from '../../m3';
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

type LocationState = { itemIds?: string[]; packageName?: string; exportVersion?: AlbumExportVersion; includeUltraHdr?: boolean };
type ExportSizeOption = 'original' | '2048' | '1600' | '1024';

export function readInitialHdrChoice(searchParams: URLSearchParams, state: LocationState | null): boolean | null {
  if (typeof state?.includeUltraHdr === 'boolean') return state.includeUltraHdr;
  const hdr = searchParams.get('hdr');
  if (hdr === '1' || hdr === 'true') return true;
  if (hdr === '0' || hdr === 'false') return false;
  return null;
}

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
  const [watermark, setWatermark] = useState<PostWatermarkSettings>({ ...DEFAULT_WATERMARK_SETTINGS, enabled: true });
  const [packageName, setPackageName] = useState(() => state?.packageName || searchParams.get('name') || '');
  const [version, setVersion] = useState<AlbumExportVersion>(() => ((state?.exportVersion || searchParams.get('version')) === 'optimized' ? 'optimized' : 'raw'));
  const [exportSize, setExportSize] = useState<ExportSizeOption>('original');
  const [hdrChoice, setHdrChoice] = useState<boolean | null>(() => readInitialHdrChoice(searchParams, state));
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
        setWatermark({ ...DEFAULT_WATERMARK_SETTINGS, ...settings, enabled: true });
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
  const watermarkableItems = useMemo(() => items.filter(isWatermarkableAlbumItem), [items]);
  const skippedCount = items.length - watermarkableItems.length;
  const hdrReadyCount = useMemo(() => watermarkableItems.filter((item) => item.hdr?.status === 'ready').length, [watermarkableItems]);
  const includeUltraHdr = hdrReadyCount > 0 && (hdrChoice ?? true);
  const firstImage = watermarkableItems[0];
  const sampleUrl = firstImage?.optimizedUrl || firstImage?.thumbnailUrl || firstImage?.imageUrl;
  const size = items.reduce((sum, item) => {
    const useOptimized = version === 'optimized' && isWatermarkableAlbumItem(item);
    return sum + ((useOptimized ? item.optimizedSize || item.size : item.size) || 0);
  }, 0);
  const isImageProject = project ? projectMediaType(project) === 'image' : false;
  const hasWatermarkText = Boolean(watermark.text.trim());
  const hasVisibleOpacity = watermark.opacity > 0;
  const canExport = Boolean(id && packageName.trim() && watermarkableItems.length > 0 && hasWatermarkText && hasVisibleOpacity && !submitting && isImageProject);
  const maxDimension = exportSize === 'original' ? undefined : Number(exportSize);
  const validationHint = !hasWatermarkText
    ? t('v2.watermark.enterText')
    : !hasVisibleOpacity
      ? t('v2.watermark.opacityRequired')
      : undefined;

  const start = async () => {
    if (!id || !canExport) return;
    setSubmitting(true);
    setSavingWatermark(true);
    try {
      // Omit `enabled` so a failed settings load or concurrent toggle in another
      // tab can never overwrite the user's saved campaign watermark toggle.
      const { enabled: _ignoredEnabled, ...styleSettings } = watermark;
      await updatePostWatermarkSettings(styleSettings);
      setSavingWatermark(false);
      await startAlbumExport(id, scoped, packageName, version, {
        watermarkSettings: { ...watermark, enabled: true },
        ...(includeUltraHdr ? { includeUltraHdr: true } : {}),
        ...(maxDimension ? { maxDimension } : {}),
      });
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
            <Button
              variant="filled"
              icon="download"
              loading={submitting}
              disabled={!canExport}
              title={validationHint}
              onClick={() => void start()}
              emphasized
            >
              {submitting ? t('v2.watermark.queueing') : t('v2.watermark.startExport')}
            </Button>
          </>
        }
      />
      <div className="flex flex-col gap-5">
        <div className="flex flex-col gap-3">
          <TextField variant="outlined" label={t('v2.watermark.packageName')} leadingIcon="folder_zip" value={packageName} onValueChange={setPackageName} fullWidth />
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex flex-wrap items-center gap-2">
              <Text variant="label-medium" className="text-on-surface-variant">
                {t('v2.watermark.version')}
              </Text>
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
            <div className="flex flex-wrap items-center gap-2">
              <Text variant="label-medium" className="text-on-surface-variant">
                {t('v2.watermark.exportSize')}
              </Text>
              <Segmented<ExportSizeOption>
                aria-label={t('v2.watermark.exportSize')}
                value={exportSize}
                onChange={setExportSize}
                options={[
                  { value: 'original', label: t('v2.watermark.originalSize') },
                  { value: '2048', label: t('v2.watermark.exportSizePx', { size: 2048 }) },
                  { value: '1600', label: t('v2.watermark.exportSizePx', { size: 1600 }) },
                  { value: '1024', label: t('v2.watermark.exportSizePx', { size: 1024 }) },
                ]}
              />
            </div>
          </div>
          {hdrReadyCount > 0 && (
            <Switch
              label={t('ultraHdr.exportOptionLabel')}
              supportingText={t('ultraHdr.exportOptionHint', { ready: hdrReadyCount, total: watermarkableItems.length })}
              checked={includeUltraHdr}
              onChange={() => setHdrChoice(!includeUltraHdr)}
            />
          )}
        </div>
        <WatermarkSettingsPanel
          settings={watermark}
          sampleUrl={sampleUrl}
          isSaving={savingWatermark}
          onChange={setWatermark}
          title={t('v2.watermark.exportSettingsTitle')}
          description={t('v2.watermark.exportSettingsDescription')}
          statusText={validationHint ?? t(includeUltraHdr ? 'v2.watermark.exportOutputHintHdr' : 'v2.watermark.exportOutputHint')}
          showEnabledToggle={false}
          minOpacity={0.05}
        />
        <Section
          variant="card"
          icon={<Icon name="inventory_2" />}
          title={
            <span className="inline-flex items-center gap-2">
              {t('v2.watermark.images')} <StatusPill>{watermarkableItems.length}</StatusPill>
            </span>
          }
          actions={
            <span className="inline-flex flex-wrap items-center gap-2">
              {skippedCount > 0 && <StatusPill tone="warning">{t('v2.watermark.skippedNonImage', { count: skippedCount })}</StatusPill>}
              <StatusPill tone="secondary">
                {scoped ? t('v2.watermark.selectedScope') : t('v2.watermark.fullAlbum')}
                {size ? ` - ${formatSize(size)}` : ''}
              </StatusPill>
            </span>
          }
        >
          {items.length > 0 ? (
            <div className="v2-thumb-grid">
              {items.map((item, index) => {
                const thumb = item.thumbnailUrl || item.optimizedUrl || item.imageUrl;
                const willWatermark = isWatermarkableAlbumItem(item);
                return (
                  <ThumbTile
                    key={item.id}
                    src={thumb ? imageDisplayUrl(thumb) : null}
                    badge={`#${(index + 1).toString().padStart(2, '0')}`}
                    title={albumFilename(item)}
                    meta={willWatermark ? t('v2.watermark.watermarkedBadge') : item.format || t('v2.watermark.unchangedBadge')}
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
