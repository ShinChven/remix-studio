import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchRunnerSettings, saveRunnerSettings } from '../../../api';
import { Button, TextField } from '../../../m3';
import type { RunnerServerSettings as Settings } from '../../../types';
import { useAction } from '../../lib/useAction';
import { useAsyncData } from '../../lib/useAsyncData';
import { NumberField } from '../../ui/NumberField';
import { Section } from '../../ui/Page';

/** Name, smallest and largest value. The server checks them again. */
const NUMBERS: [Exclude<keyof Settings, 'minRunnerVersion'>, number, number][] = [
  ['heartbeatSeconds', 5, 60],
  ['leaseSeconds', 30, 600],
  ['claimWaitSeconds', 5, 50],
  ['maxRunnersPerUser', 1, 1000],
  ['maxWaitingJobsPerUser', 1, 100_000],
];

/** Settings for every user's runners. Only admins see this. */
export function RunnerServerSettings() {
  const { t } = useTranslation();
  const action = useAction();
  const [draft, setDraft] = useState<Settings | null>(null);
  const saved = useAsyncData(fetchRunnerSettings, []);
  const settings = draft ?? saved.data;
  if (!settings) return null;

  const save = () => action.run(async () => {
    saved.setData(await saveRunnerSettings(settings));
    setDraft(null);
  }, { success: t('v2.runners.saved') });

  return (
    <Section
      variant="card"
      icon="tune"
      title={t('v2.runners.admin.title')}
      description={t('v2.runners.admin.description')}
      actions={<Button variant="tonal" size="sm" disabled={!draft} loading={action.isBusy()} onClick={() => void save()}>{t('v2.runners.save')}</Button>}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        {NUMBERS.map(([key, min, max]) => (
          <NumberField
            key={key}
            integer
            variant="outlined"
            fullWidth
            label={t(`v2.runners.admin.${key}`)}
            supportingText={`${min}–${max}`}
            min={min}
            max={max}
            value={settings[key]}
            onValueChange={(value) => setDraft({ ...settings, [key]: value })}
          />
        ))}
        <TextField
          variant="outlined"
          fullWidth
          label={t('v2.runners.admin.minRunnerVersion')}
          value={settings.minRunnerVersion}
          onValueChange={(minRunnerVersion) => setDraft({ ...settings, minRunnerVersion })}
        />
      </div>
    </Section>
  );
}
