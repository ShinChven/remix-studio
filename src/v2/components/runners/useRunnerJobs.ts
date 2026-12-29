import { useCallback, useMemo } from 'react';
import { fetchRunnerJobs } from '../../../api';
import type { Job, Provider, RunnerJobStatus } from '../../../types';
import { useAsyncData } from '../../lib/useAsyncData';

/** Keeps the time left on waiting jobs right, and catches up if the change feed drops. */
const REFRESH_MS = 30_000;

/**
 * Where a project's jobs on the user's own runners stand, by job id. The list is
 * fetched when a job is added or changes state; steps in between arrive over
 * the project's change feed and go to `update`.
 */
export function useRunnerJobs(projectId: string, jobs: Job[], providers: Provider[]) {
  const waiting = useMemo(() => {
    const runnerProviders = new Set(providers.filter((provider) => provider.type === 'RemixRunner').map((provider) => provider.id));
    if (runnerProviders.size === 0) return '';
    return jobs
      .filter((job) => (job.status === 'pending' || job.status === 'processing') && job.providerId && runnerProviders.has(job.providerId))
      .map((job) => `${job.id}:${job.status}`)
      .join(',');
  }, [jobs, providers]);

  const { data, setData } = useAsyncData(
    async () => new Map((await fetchRunnerJobs(projectId)).map((status) => [status.jobId, status])),
    [projectId, waiting],
    { enabled: waiting !== '', pollMs: waiting !== '' && REFRESH_MS },
  );

  const update = useCallback((status: RunnerJobStatus) => setData((current) => new Map(current).set(status.jobId, status)), [setData]);
  return { statuses: data, update };
}
