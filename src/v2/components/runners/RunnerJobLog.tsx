import { useTranslation } from 'react-i18next';
import { fetchRunnerJobLogs } from '../../../api';
import { uiLocale } from '../../lib/format';
import { useAsyncData } from '../../lib/useAsyncData';
import { DetailBlock } from '../project/JobDetails';

/** What the runner reported while it worked on a job. Shows nothing for jobs without a log. */
export function RunnerJobLog({ jobId }: { jobId: string }) {
  const { t } = useTranslation();
  const { data: lines } = useAsyncData(() => fetchRunnerJobLogs(jobId), [jobId]);
  if (!lines?.length) return null;
  const text = lines.map((line) => `${new Date(line.time).toLocaleTimeString(uiLocale())} ${line.runnerName ? `[${line.runnerName}] ` : ''}${line.message}`).join('\n');
  return (
    <DetailBlock label={t('v2.runners.log')} copy={text}>
      <div className="v2-code-block font-mono">
        {lines.map((line, index) => (
          <div key={index} className={line.level === 'error' ? 'text-error' : undefined}>
            {new Date(line.time).toLocaleTimeString(uiLocale())} {line.runnerName && `[${line.runnerName}] `}{line.message}
          </div>
        ))}
      </div>
    </DetailBlock>
  );
}
