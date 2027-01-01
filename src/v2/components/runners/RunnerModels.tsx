import { useTranslation } from 'react-i18next';
import { Text } from '../../../m3';
import type { RunnerModel } from '../../../types';

/** The models a runner can run, folded away until asked for, with what each one supports. */
export function RunnerModels({ models }: { models: RunnerModel[] }) {
  const { t } = useTranslation();
  if (models.length === 0) return null;
  const inputs = (model: RunnerModel) =>
    (['image', 'video', 'audio'] as const).flatMap((type) => (model.inputs[type] ? [t(`v2.runners.models.${type}`, { count: model.inputs[type] })] : []));
  return (
    <details className="v2-disclosure mt-1">
      <summary>
        <Text variant="label-large">{t('v2.runners.models.count', { count: models.length })}</Text>
      </summary>
      <ul className="flex flex-col gap-3 pt-2">
        {models.map((model) => (
          <li key={model.key} className="flex min-w-0 flex-col gap-1">
            <Text variant="title-small">{model.name}</Text>
            <Text variant="body-small" className="break-all font-mono text-on-surface-variant">{model.key}</Text>
            <Text variant="body-small" className="text-on-surface-variant">{t(model.task === 'upscale' ? 'v2.runners.models.scales' : 'v2.runners.models.sizes', { list: [...model.qualities, ...model.resolutions].join(', ') })}</Text>
            {model.aspectRatios.length > 0 && <Text variant="body-small" className="text-on-surface-variant">{t('v2.runners.models.ratios', { list: model.aspectRatios.join(', ') })}</Text>}
            <Text variant="body-small" className="text-on-surface-variant">{t('v2.runners.models.references', { list: inputs(model).join(', ') || t('v2.runners.models.none') })}</Text>
            {model.loras && <Text variant="body-small" className="text-on-surface-variant">{t('v2.runners.models.loras', { list: model.loras.join(', ') || t('v2.runners.models.none') })}</Text>}
          </li>
        ))}
      </ul>
    </details>
  );
}
