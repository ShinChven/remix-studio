import type { TFunction } from 'i18next';
import type { RunnerJobStatus, RunnerState } from '../../../types';
import type { Tone } from '../../ui/Stat';

export const RUNNER_STATES: Record<RunnerState, { tone: Tone; icon: string }> = {
  idle: { tone: 'success', icon: 'check_circle' },
  busy: { tone: 'primary', icon: 'progress_activity' },
  paused: { tone: 'warning', icon: 'pause' },
  paused_failures: { tone: 'error', icon: 'error' },
  update_needed: { tone: 'warning', icon: 'system_update_alt' },
  expired: { tone: 'error', icon: 'timer_off' },
  disabled: { tone: 'error', icon: 'block' },
  offline: { tone: 'neutral', icon: 'cloud_off' },
};

/** A wait such as "1 h 52 min", never less than a minute. */
export function waitText(t: TFunction, ms: number): string {
  const total = Math.max(1, Math.round(ms / 60_000));
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  if (hours === 0) return t('v2.runners.minutes', { count: minutes });
  if (minutes === 0) return t('v2.runners.hours', { count: hours });
  return t('v2.runners.hoursMinutes', { hours, minutes });
}

/** What a runner is doing with a job: "Generating 3/6". */
export function stageText(t: TFunction, status: RunnerJobStatus): string {
  const stage = t(`v2.runners.stages.${status.stage ?? 'starting'}`);
  return status.total ? `${stage} ${status.step ?? 0}/${status.total}` : stage;
}

/** Where a job stands in the runner queue, in a few words. */
export function jobStatusText(t: TFunction, status: RunnerJobStatus): string {
  if (status.state === 'queued') return t('v2.runners.job.queued');
  if (status.state === 'waiting_for_runner') {
    const waiting = t('v2.runners.job.waiting');
    return status.deadlineAt ? `${waiting} · ${t('v2.runners.job.timeLeft', { time: waitText(t, status.deadlineAt - Date.now()) })}` : waiting;
  }
  return [stageText(t, status), status.runnerName].filter(Boolean).join(' · ');
}
