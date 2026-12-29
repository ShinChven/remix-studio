import { jobStatusText } from '../components/runners/runnerStatus';
import { uiLocale } from '../lib/format';
import type { TFunction } from 'i18next';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router-dom';
import { clearFailedQueueJobs, fetchQueueJobs, fetchQueueStatus, getUltraHdrQueueStatus, retryFailedUltraHdr } from '../../api';
import { Button, Icon, IconButton, LinearProgress, Text } from '../../m3';
import { QUEUE_MONITOR_PAGE_SIZE, type QueueMonitorJob, type QueueMonitorProject, type QueueMonitorProvider, type QueueMonitorView } from '../../types';
import { ProviderLogo } from '../components/ProviderLogo';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { EmptyState, ErrorState, LoadingState, Page, PageHeader } from '../ui/Page';
import type { ActionMenuItem } from '../ui/ActionMenu';
import { ListTitle } from '../ui/ListBar';
import { ListPane, type ListPaneProps } from '../ui/ListPane';
import { Row, RowList } from '../ui/Rows';
import { StatTile, StatusPill, type Tone } from '../ui/Stat';
import { Segmented } from '../ui/Toolbar';
import { useToast } from '../ui/useToast';
import { useAsyncData } from '../lib/useAsyncData';

/** How often the page reads the queues again. */
const POLL_MS = 5000;

type ClearTarget = { type: 'all'; name: string } | { type: 'project'; id: string; name: string } | { type: 'provider'; id: string; name: string };

const resolveView = (value: string | null): QueueMonitorView => (value === 'providers' ? 'providers' : 'projects');
const formatTime = (value: number | undefined, t: TFunction) =>
  value ? new Intl.DateTimeFormat(uiLocale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(value)) : t('queueMonitor.unknown');

function stateTone(job: QueueMonitorJob): Tone {
  if (job.queueState === 'running' || job.queueState === 'detached') return 'primary';
  if (job.queueState === 'queued' || job.queueState === 'waiting') return 'warning';
  if (job.queueState === 'failed') return 'error';
  return 'neutral';
}

const STATE_ICONS: Record<QueueMonitorJob['queueState'], string> = {
  running: 'progress_activity',
  detached: 'cloud_sync',
  queued: 'hourglass_top',
  waiting: 'schedule',
  failed: 'error',
};

/** One job as a list row: state on the leading tile, the prompt as its title; a click opens its options and full text. */
function JobRow({ job, showProject, showProvider }: { job: QueueMonitorJob; showProject?: boolean; showProvider?: boolean }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const tone = stateTone(job);
  const options = [job.aspectRatio, job.quality, job.format?.toUpperCase(), job.resolution, job.duration !== undefined ? `${job.duration}s` : undefined, job.sound ? `Sound: ${job.sound}` : undefined].filter(Boolean);
  return (
    <Row
      className="v2-queue-row"
      onClick={() => setExpanded((open) => !open)}
      selected={expanded}
      lead={
        <span className="v2-feed-thumb" data-tone={tone}>
          <Icon name={STATE_ICONS[job.queueState]} className={job.queueState === 'running' ? 'v2-queue-row__spin' : undefined} />
        </span>
      }
      title={expanded ? <span className="whitespace-pre-wrap break-words">{job.prompt}</span> : <span className="line-clamp-2 sm:block sm:truncate" title={job.prompt}>{job.prompt}</span>}
      meta={
        <>
          <span className="v2-queue-row__state" data-tone={tone}>
            {job.runner ? jobStatusText(t, job.runner) : t(`queueMonitor.states.${job.queueState}`)}
          </span>
          {showProject && (
            <>
              <span className="v2-meta-dot">·</span>
              <Link to={`/project/${job.projectId}`} className="v2-link">
                {job.projectName}
              </Link>
            </>
          )}
          {showProvider && job.providerName && (
            <>
              <span className="v2-meta-dot">·</span>
              <span>{job.providerName}</span>
            </>
          )}
          {job.modelName && (
            <>
              <span className="v2-meta-dot">·</span>
              <span>{job.modelName}</span>
            </>
          )}
          <span className="v2-meta-dot">·</span>
          <span className="tabular-nums">{formatTime(job.createdAt, t)}</span>
          {job.taskId && (
            <span className="v2-info-chip" title={job.taskId}>
              {t('queueMonitor.taskShort')} {job.taskId.slice(0, 8)}
            </span>
          )}
          {job.error && !expanded && (
            <span className="line-clamp-2 w-full text-error [overflow-wrap:anywhere] sm:block sm:truncate" title={job.error}>
              {job.error}
            </span>
          )}
        </>
      }
      actions={<Icon name="expand_more" className="v2-queue-row__chevron text-on-surface-variant" />}
    >
      {expanded && (options.length > 0 || job.error) && (
        <div className="v2-queue-row__detail">
          {options.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {options.map((option) => (
                <span key={option} className="v2-info-chip">
                  {option}
                </span>
              ))}
            </div>
          )}
          {job.error && (
            <Text variant="body-small" className="whitespace-pre-wrap break-all text-error">
              {job.error}
            </Text>
          )}
        </div>
      )}
    </Row>
  );
}

/** Running, queued and failed counts for one pane; zeros stay out of the way. */
function QueueCounts({ running, queued, failed }: { running: number; queued: number; failed: number }) {
  const { t } = useTranslation();
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      {running > 0 && (
        <StatusPill tone="primary" icon="progress_activity">
          {running} {t('queueMonitor.metrics.running')}
        </StatusPill>
      )}
      {queued > 0 && (
        <StatusPill tone="warning" icon="hourglass_top">
          {queued} {t('queueMonitor.metrics.queued')}
        </StatusPill>
      )}
      {failed > 0 && (
        <StatusPill tone="error" icon="error">
          {failed} {t('queueMonitor.metrics.failed')}
        </StatusPill>
      )}
    </span>
  );
}

function clearFailedItem(t: TFunction, count: number, onSelect: () => void): ActionMenuItem[] {
  return count > 0 ? [{ key: 'clear-failed', icon: 'mop', label: t('projectViewer.queue.clearAllFailed'), danger: true, onSelect }] : [];
}

/**
 * A pane's jobs, a page at a time: failed ones pile up until they are cleared. The first page comes
 * with the queue status; a later one is loaded, and kept current, while it is open.
 */
function useJobPages(scope: { projectId: string } | { providerId: string }, source: Pick<QueueMonitorProject, 'jobs' | 'pendingJobs' | 'processingJobs' | 'failedJobs'>) {
  const [page, setPage] = useState(1);
  const total = source.pendingJobs + source.processingJobs + source.failedJobs;
  const current = Math.min(page, Math.max(1, Math.ceil(total / QUEUE_MONITOR_PAGE_SIZE)));
  const later = useAsyncData(() => fetchQueueJobs(scope, current), [current], { enabled: current > 1, pollMs: POLL_MS });
  const jobs = current > 1 ? (later.data?.items ?? source.jobs) : source.jobs;
  const pane = {
    loading: false,
    refreshing: current > 1 && (later.loading || later.refreshing),
    error: current > 1 ? later.error : null,
    onRetry: () => void later.reload(),
    count: jobs.length,
    paging: { page: current, pageSize: QUEUE_MONITOR_PAGE_SIZE, total, onPageChange: setPage },
  } satisfies Partial<ListPaneProps>;
  return { jobs, total, pane };
}

function ProjectPane({ project, onClear }: { project: QueueMonitorProject; onClear: (target: ClearTarget) => void }) {
  const { t } = useTranslation();
  const { jobs, total, pane } = useJobPages({ projectId: project.id }, project);
  return (
    <ListPane
      {...pane}
      className="v2-queue-pane"
      label={project.name}
      lead={
        <ListTitle
          icon="stacks"
          count={total}
          title={
            <Link to={`/project/${project.id}`} className="v2-link">
              {project.name}
            </Link>
          }
        />
      }
      summary={
        <span className="inline-flex items-center gap-2">
          {project.status === 'archived' && <StatusPill tone="warning">{t('queueMonitor.archived')}</StatusPill>}
          {t('queueMonitor.projectUpdated', { provider: project.providerName || t('queueMonitor.noProvider'), time: formatTime(project.latestJobAt, t) })}
        </span>
      }
      tools={<QueueCounts running={project.runningJobs + project.detachedJobs} queued={project.queuedJobs + project.waitingJobs} failed={project.failedJobs} />}
      menuItems={clearFailedItem(t, project.failedJobs, () => onClear({ type: 'project', id: project.id, name: project.name }))}
      empty={{ icon: 'check_circle', title: t('queueMonitor.empty.projectsTitle') }}
    >
      <RowList className="v2-list-pane__grid">
        {jobs.map((job) => (
          <JobRow key={job.id} job={job} showProvider />
        ))}
      </RowList>
    </ListPane>
  );
}

function ProviderPane({ provider, onClear }: { provider: QueueMonitorProvider; onClear: (target: ClearTarget) => void }) {
  const { t } = useTranslation();
  const percent = provider.concurrency > 0 ? Math.min(100, (provider.activeSlots / provider.concurrency) * 100) : 0;
  const { jobs, total, pane } = useJobPages({ providerId: provider.id }, provider);
  return (
    <ListPane
      {...pane}
      className="v2-queue-pane"
      label={provider.name}
      lead={
        <div className="v2-list-title">
          <ProviderLogo type={provider.type} size={20} />
          <Text as="h2" variant="title-medium" emphasized className="v2-list-title__text">
            <Link to={`/provider/${provider.id}`} className="v2-link">
              {provider.name}
            </Link>
          </Text>
          {total > 0 && <span className="v2-count v2-list-title__count">{total}</span>}
        </div>
      }
      summary={
        <span className="inline-flex items-center gap-2 tabular-nums">
          <LinearProgress value={percent} aria-label={t('queueMonitor.metrics.slots')} className="w-20" />
          {provider.activeSlots} / {provider.concurrency} {t('queueMonitor.metrics.slots')}
        </span>
      }
      tools={<QueueCounts running={provider.runningJobs + provider.detachedJobs} queued={provider.queuedJobs + provider.waitingJobs} failed={provider.failedJobs} />}
      menuItems={clearFailedItem(t, provider.failedJobs, () => onClear({ type: 'provider', id: provider.id, name: provider.name }))}
      empty={{ icon: 'check_circle', title: t('queueMonitor.noProviderJobs') }}
    >
      <RowList className="v2-list-pane__grid">
        {jobs.map((job) => (
          <JobRow key={job.id} job={job} showProject />
        ))}
      </RowList>
    </ListPane>
  );
}

/** Providers with nothing queued: one compact row each instead of a pane apiece. */
function IdleProviders({ providers }: { providers: QueueMonitorProvider[] }) {
  const { t } = useTranslation();
  const label = t('v2.queueMonitor.idleProviders', { defaultValue: 'Idle providers' });
  return (
    <ListPane className="v2-queue-pane" label={label} lead={<ListTitle title={label} icon="bedtime" count={providers.length} />} loading={false} count={providers.length} empty={{ title: label }}>
      <RowList columns={2} className="v2-list-pane__grid">
        {providers.map((provider) => (
          <Row
            key={provider.id}
            to={`/provider/${provider.id}`}
            lead={
              <span className="v2-feed-thumb">
                <ProviderLogo type={provider.type} size={20} />
              </span>
            }
            title={provider.name}
            meta={
              <span className="tabular-nums">
                {provider.activeSlots} / {provider.concurrency} {t('queueMonitor.metrics.slots')}
              </span>
            }
            phoneActions="none"
            actions={<Icon name="arrow_forward" size={18} className="m3-mirror-rtl text-on-surface-variant" />}
          />
        ))}
      </RowList>
    </ListPane>
  );
}

export function QueueMonitor() {
  const { t } = useTranslation();
  const toast = useToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const view = resolveView(searchParams.get('view'));
  // The queues move on their own, so the page keeps itself current.
  const queue = useAsyncData(() => fetchQueueStatus(view), [view], { pollMs: POLL_MS });
  const hdrQueue = useAsyncData(() => getUltraHdrQueueStatus(), [], { pollMs: POLL_MS });
  const hdrStatus = hdrQueue.data ?? null;
  const [retryingHdr, setRetryingHdr] = useState(false);
  const status = queue.data ?? null;
  const isLoading = queue.loading;
  const error = queue.error ? t('queueMonitor.loadError') : null;
  const load = (showLoading = true) => queue.reload(!showLoading);
  const [clearing, setClearing] = useState(false);
  const [clearTarget, setClearTarget] = useState<ClearTarget | null>(null);

  const totals = status?.totals;
  const projects = status?.projects || [];
  const providers = status?.providers || [];
  const busyProviders = providers.filter((p) => p.jobs.length > 0 || p.failedJobs > 0);
  const idleProviders = providers.filter((p) => p.jobs.length === 0 && p.failedJobs === 0);

  const setView = (next: QueueMonitorView) =>
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev);
      if (next === 'projects') params.delete('view');
      else params.set('view', next);
      return params;
    });

  return (
    <Page density="compact">
      <PageHeader
        title={t('queueMonitor.title')}
        description={
          <>
            {t('queueMonitor.description')}
            {status && (
              <span className="tabular-nums">
                {' '}
                · {t('queueMonitor.updatedAt')} {formatTime(status.updatedAt, t)}
              </span>
            )}
          </>
        }
        backLink={{ to: '/projects', label: t('projects.title') }}
        actions={
          <>
            <Segmented<QueueMonitorView>
              value={view}
              onChange={setView}
              options={[
                { value: 'projects', label: t('queueMonitor.projectView'), icon: 'stacks' },
                { value: 'providers', label: t('queueMonitor.providerView'), icon: 'dns' },
              ]}
            />
            {(totals?.failedJobs || 0) > 0 && (
              <Button variant="tonal" icon="mop" className="v2-button-danger" loading={clearing} onClick={() => setClearTarget({ type: 'all', name: t('queueMonitor.title') })}>
                {t('projectViewer.queue.clearAllFailed')}
              </Button>
            )}
            <IconButton icon="refresh" variant="tonal" label={t('queueMonitor.refresh')} tooltip disabled={queue.refreshing} onClick={() => void load()} />
          </>
        }
      />
      {totals && (
        <div className="v2-stat-grid mb-4">
          <StatTile icon="progress_activity" label={t('queueMonitor.metrics.running')} value={totals.runningJobs + totals.detachedJobs} />
          <StatTile icon="hourglass_top" label={t('queueMonitor.metrics.queued')} value={totals.queuedJobs + totals.waitingJobs} />
          <StatTile icon="pending" label={t('queueMonitor.metrics.pending')} value={totals.pendingJobs} />
          <StatTile icon="error" label={t('queueMonitor.metrics.failed')} value={totals.failedJobs} tone={totals.failedJobs > 0 ? 'error' : 'neutral'} />
          <StatTile className="v2-stat-grid__span-mobile" icon="memory" label={t('queueMonitor.metrics.slots')} value={<span className="tabular-nums">{totals.activeSlots} / {totals.concurrency}</span>} />
        </div>
      )}
      {hdrStatus && (hdrStatus.pending > 0 || hdrStatus.processing > 0 || hdrStatus.failed > 0) && (
        <ListPane
          className="v2-queue-pane mb-4"
          label={t('ultraHdr.queueTitle')}
          lead={<ListTitle icon="hdr_on" title={t('ultraHdr.queueTitle')} count={hdrStatus.pending + hdrStatus.processing + hdrStatus.failed} />}
          loading={false}
          count={hdrStatus.items.length}
          empty={null}
          tools={
            <span className="flex flex-wrap items-center gap-1.5">
              {hdrStatus.processing > 0 && <StatusPill tone="primary">{t('ultraHdr.statusProcessing')} {hdrStatus.processing}</StatusPill>}
              {hdrStatus.pending > 0 && <StatusPill tone="warning">{t('ultraHdr.statusPending')} {hdrStatus.pending}</StatusPill>}
              {hdrStatus.failed > 0 && <StatusPill tone="error">{t('ultraHdr.statusFailed')} {hdrStatus.failed}</StatusPill>}
              <StatusPill tone="neutral">{t('queueMonitor.metrics.slots')} {hdrStatus.concurrency}</StatusPill>
              {hdrStatus.failed > 0 && (
                <Button
                  variant="tonal"
                  size="sm"
                  icon="refresh"
                  loading={retryingHdr}
                  onClick={async () => {
                    setRetryingHdr(true);
                    try {
                      const res = await retryFailedUltraHdr();
                      toast.success(t('ultraHdr.retriedCount', { count: res.retried }));
                      await hdrQueue.reload(true);
                    } catch {
                      toast.error(t('ultraHdr.retryFailed'));
                    } finally {
                      setRetryingHdr(false);
                    }
                  }}
                >
                  {t('ultraHdr.retryFailedBtn')}
                </Button>
              )}
            </span>
          }
        >
          <RowList>
            {hdrStatus.items.map((item) => {
              const tone: Tone = item.status === 'processing' ? 'primary' : item.status === 'failed' ? 'error' : 'warning';
              return (
                <Row
                  key={item.id}
                  lead={
                    item.thumbnailUrl ? (
                      <img src={item.thumbnailUrl} alt="" className="w-10 h-10 rounded object-cover" />
                    ) : (
                      <span className="v2-feed-thumb" data-tone={tone}>
                        <Icon name="hdr_on" />
                      </span>
                    )
                  }
                  title={
                    <Link to={`/project/${item.projectId}/ultra-hdr?item=${item.albumItemId}`} className="v2-link">
                      {item.projectName || item.projectId} · s{item.stops} k{item.knee} {item.sat > 0 ? `rgb${item.sat}` : '1ch'}
                      {item.gainMapQuality !== 100 ? ` q${item.gainMapQuality}` : ''}{item.gainMapScale !== 1 ? ` 1/${item.gainMapScale}` : ''}
                    </Link>
                  }
                  meta={
                    <>
                      <span className="v2-queue-row__state" data-tone={tone}>
                        {item.status === 'processing'
                          ? t('ultraHdr.statusProcessing')
                          : item.status === 'failed'
                            ? t('ultraHdr.statusFailed')
                            : t('ultraHdr.statusPending')}
                      </span>
                      <span className="v2-meta-dot">·</span>
                      <span className="tabular-nums">{formatTime(item.updatedAt, t)}</span>
                      {item.error && (
                        <>
                          <span className="v2-meta-dot">·</span>
                          <span className="text-error truncate max-w-md">{item.error}</span>
                        </>
                      )}
                    </>
                  }
                />
              );
            })}
          </RowList>
        </ListPane>
      )}
      {error && <ErrorState message={error} onRetry={() => void queue.reload()} retryLabel={t('v2.common.retry')} />}
      {isLoading ? (
        <LoadingState />
      ) : view === 'projects' ? (
        projects.length > 0 ? (
          <div className="flex flex-col gap-3">
            {projects.map((p) => (
              <ProjectPane key={p.id} project={p} onClear={setClearTarget} />
            ))}
          </div>
        ) : (
          <EmptyState icon="view_list" shape="clover-4" title={t('queueMonitor.empty.projectsTitle')} description={t('queueMonitor.empty.description')} />
        )
      ) : providers.length > 0 ? (
        <div className="flex flex-col gap-3">
          {busyProviders.map((p) => (
            <ProviderPane key={p.id} provider={p} onClear={setClearTarget} />
          ))}
          {idleProviders.length > 0 && <IdleProviders providers={idleProviders} />}
        </div>
      ) : (
        <EmptyState icon="dns" shape="clover-4" title={t('queueMonitor.empty.providersTitle')} description={t('queueMonitor.empty.description')} />
      )}
      <ConfirmDialog
        open={clearTarget !== null}
        tone="danger"
        title={t('projectViewer.confirm.clearFailedJobs.title')}
        message={
          clearTarget?.type === 'project'
            ? t('v2.queueMonitor.confirm.clearProjectFailed', { name: clearTarget.name, defaultValue: `Clear failed jobs for project "${clearTarget.name}"?` })
            : clearTarget?.type === 'provider'
              ? t('v2.queueMonitor.confirm.clearProviderFailed', { name: clearTarget.name, defaultValue: `Clear failed jobs for provider queue "${clearTarget.name}"?` })
              : t('projectViewer.confirm.clearFailedJobs.message')
        }
        confirmLabel={t('projectViewer.confirm.clearFailedJobs.confirm')}
        onClose={() => setClearTarget(null)}
        onConfirm={async () => {
          const target = clearTarget;
          if (!target) return;
          setClearing(true);
          try {
            const result = await clearFailedQueueJobs(target.type === 'project' ? { projectId: target.id } : target.type === 'provider' ? { providerId: target.id } : {});
            toast.success(t('v2.queueMonitor.clearFailedSuccess', { count: result.cleared, defaultValue: `Cleared ${result.cleared} failed job${result.cleared === 1 ? '' : 's'}` }));
            await load(false);
          } catch (err) {
            console.error(err);
            toast.error(t('v2.queueMonitor.clearFailedError', { defaultValue: 'Failed to clear failed jobs.' }));
          } finally {
            setClearing(false);
          }
        }}
      />
    </Page>
  );
}
