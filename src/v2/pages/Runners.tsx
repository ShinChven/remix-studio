import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { addRunner, fetchRunners, pauseRunner, removeRunner, renameRunner, resumeRunner, rotateRunnerSecret, saveRunnerWait, type RunnerCredential } from '../../api';
import { useAuth } from '../app/auth';
import { Button, Icon, Select } from '../../m3';
import type { RunnerInfo } from '../../types';
import { RUNNER_STATES, stageText, waitText } from '../components/runners/runnerStatus';
import { RunnerServerSettings } from '../components/runners/RunnerServerSettings';
import { RunnerSetupDialog } from '../components/runners/RunnerSetupDialog';
import { relativeTime } from '../components/users/userMeta';
import { errorText } from '../lib/errors';
import { useAction } from '../lib/useAction';
import { useAsyncData } from '../lib/useAsyncData';
import { ActionMenu } from '../ui/ActionMenu';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { EmptyState, ErrorState, LoadingState, Page, PageHeader, Section } from '../ui/Page';
import { PromptDialog } from '../ui/PromptDialog';
import { Row, RowList, RowTitle } from '../ui/Rows';
import { StatusPill } from '../ui/Stat';

/** Steps of running jobs move on without a change event, so the page also looks by itself. */
const BUSY_REFRESH_MS = 5_000;
const IDLE_REFRESH_MS = 30_000;
const WAIT_CHOICES = [15, 30, 60, 120, 240, 480, 1440];

type Pending = { kind: 'rename' | 'rotate' | 'remove'; runner: RunnerInfo };

/** The user's own machines that run models for them: add, watch and manage them. */
export function Runners() {
  const { t, i18n } = useTranslation();
  const action = useAction();
  const isAdmin = useAuth().user?.role === 'admin';
  const overview = useAsyncData(fetchRunners, [], {
    live: (event) => event.resource === 'runner',
    pollMs: (data) => (data?.runners.some((runner) => runner.currentJobs.length > 0) ? BUSY_REFRESH_MS : IDLE_REFRESH_MS),
  });
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [credential, setCredential] = useState<(RunnerCredential & { isNew: boolean }) | null>(null);

  /** Change something, then show the result. */
  const change = (work: () => Promise<unknown>, options: { success?: string; rethrow?: boolean } = {}) =>
    action.run(async () => {
      await work();
      await overview.reload(true);
    }, options);

  if (overview.error && !overview.data) {
    return <Page width="default"><ErrorState message={errorText(overview.error, t('v2.common.loadFailed'))} onRetry={() => void overview.reload()} retryLabel={t('v2.common.retry')} /></Page>;
  }
  if (!overview.data) return <LoadingState minHeight={400} />;
  const { runners, maxRunners, minVersion, waitMinutes, waitingJobs } = overview.data;
  const addButton = (
    <Button variant="filled" icon="add" disabled={runners.length >= maxRunners} onClick={() => setAdding(true)}>
      {t('v2.runners.add')}
    </Button>
  );

  const detail = (runner: RunnerInfo) => {
    if (runner.state === 'update_needed') return t('v2.runners.updateHint', { version: minVersion });
    if (runner.state === 'paused_failures') return t('v2.runners.failuresHint', { error: runner.lastError ?? '' });
    return runner.lastError ? t('v2.runners.lastError', { error: runner.lastError }) : null;
  };

  return (
    <Page width="default">
      <PageHeader size="large" title={t('v2.runners.title')} description={t('v2.runners.description')} actions={runners.length > 0 && addButton} />

      <div className="flex flex-col gap-4">
        {runners.length === 0 ? (
          <EmptyState icon="memory" title={t('v2.runners.empty')} description={t('v2.runners.emptyHint')} action={addButton} />
        ) : (
          <RowList>
            {runners.map((runner) => {
              const state = RUNNER_STATES[runner.state];
              const paused = runner.state === 'paused' || runner.state === 'paused_failures';
              const problem = detail(runner);
              return (
                <Row
                  key={runner.id}
                  lead={<Icon name="memory" className="text-primary" />}
                  title={
                    <RowTitle status={<StatusPill tone={state.tone} icon={state.icon} busy={runner.state === 'busy'}>{t(`v2.runners.states.${runner.state}`)}</StatusPill>}>
                      {runner.name}
                    </RowTitle>
                  }
                  meta={
                    <>
                      {runner.hardware && <span>{runner.hardware.device}, {runner.hardware.memoryGb} GB</span>}
                      {runner.models.map((model) => <span key={model.key} className="v2-info-chip">{model.name}</span>)}
                      {runner.online && runner.models.length === 0 && <span className="v2-info-chip" data-tone="warning">{t('v2.runners.noModels')}</span>}
                      {runner.version && <span>v{runner.version}</span>}
                      {!runner.online && <span>{runner.lastSeenAt ? t('v2.runners.lastSeen', { time: relativeTime(runner.lastSeenAt, i18n.language) }) : t('v2.runners.neverSeen')}</span>}
                    </>
                  }
                  actions={
                    <ActionMenu
                      label={t('v2.runners.actionsFor', { name: runner.name })}
                      items={[
                        { key: 'pause', icon: 'pause', label: t('v2.runners.pause'), hidden: paused, onSelect: () => void change(() => pauseRunner(runner.id)) },
                        { key: 'resume', icon: 'play_arrow', label: t('v2.runners.resume'), hidden: !paused, onSelect: () => void change(() => resumeRunner(runner.id)) },
                        { key: 'rename', icon: 'drive_file_rename_outline', label: t('v2.runners.rename'), onSelect: () => setPending({ kind: 'rename', runner }) },
                        { key: 'rotate', icon: 'key', label: t('v2.runners.rotate'), onSelect: () => setPending({ kind: 'rotate', runner }) },
                        { key: 'remove', icon: 'delete', label: t('v2.runners.remove'), danger: true, divider: true, onSelect: () => setPending({ kind: 'remove', runner }) },
                      ]}
                    />
                  }
                >
                  {runner.currentJobs.map((job) => (
                    <div key={job.jobId} className="v2-row__meta">
                      <Link to={`/project/${job.projectId}`} className="v2-link">{job.projectName}</Link>
                      <span className="tabular-nums">{stageText(t, job)}</span>
                    </div>
                  ))}
                  {problem && <div className={runner.state === 'offline' || runner.state === 'idle' ? 'v2-row__meta' : 'v2-row__meta text-error'}>{problem}</div>}
                </Row>
              );
            })}
          </RowList>
        )}

        {runners.length > 0 && (
          <Section
            variant="card"
            icon="hourglass_top"
            title={t('v2.runners.wait.title')}
            description={t('v2.runners.wait.description')}
            actions={waitingJobs > 0 && <StatusPill tone="warning" icon="schedule">{t('v2.runners.wait.waiting', { count: waitingJobs })}</StatusPill>}
          >
            <Select
              variant="outlined"
              label={t('v2.runners.wait.label')}
              value={String(waitMinutes)}
              onChange={(value) => void change(() => saveRunnerWait(Number(value)), { success: t('v2.runners.saved') })}
              options={[...new Set([...WAIT_CHOICES, waitMinutes])].sort((a, b) => a - b).map((minutes) => ({ value: String(minutes), label: waitText(t, minutes * 60_000) }))}
            />
          </Section>
        )}
        {isAdmin && <RunnerServerSettings />}
      </div>

      <PromptDialog
        open={adding}
        icon="memory"
        title={t('v2.runners.add')}
        description={t('v2.runners.addHint')}
        label={t('v2.runners.name')}
        placeholder={t('v2.runners.namePlaceholder')}
        confirmLabel={t('v2.runners.create')}
        maxLength={100}
        onClose={() => setAdding(false)}
        onConfirm={async (name) => {
          await change(async () => setCredential({ ...(await addRunner(name)), isNew: true }), { rethrow: true });
        }}
      />
      <PromptDialog
        open={pending?.kind === 'rename'}
        icon="drive_file_rename_outline"
        title={t('v2.runners.rename')}
        label={t('v2.runners.name')}
        initialValue={pending?.runner.name}
        confirmLabel={t('v2.runners.save')}
        maxLength={100}
        onClose={() => setPending(null)}
        onConfirm={async (name) => {
          if (pending) await change(() => renameRunner(pending.runner.id, name), { rethrow: true });
        }}
      />
      <ConfirmDialog
        open={pending?.kind === 'rotate'}
        icon="key"
        title={t('v2.runners.confirmRotate', { name: pending?.runner.name })}
        message={t('v2.runners.confirmRotateMessage')}
        confirmLabel={t('v2.runners.rotate')}
        onClose={() => setPending(null)}
        onConfirm={async () => {
          if (pending) await change(async () => setCredential({ ...(await rotateRunnerSecret(pending.runner.id)), isNew: false }));
        }}
      />
      <ConfirmDialog
        open={pending?.kind === 'remove'}
        tone="danger"
        title={t('v2.runners.confirmRemove', { name: pending?.runner.name })}
        message={t('v2.runners.confirmRemoveMessage')}
        confirmLabel={t('v2.runners.remove')}
        onClose={() => setPending(null)}
        onConfirm={async () => {
          if (pending) await change(() => removeRunner(pending.runner.id), { success: t('v2.runners.removed', { name: pending.runner.name }) });
        }}
      />
      <RunnerSetupDialog credential={credential} isNew={credential?.isNew ?? false} onClose={() => setCredential(null)} />
    </Page>
  );
}
