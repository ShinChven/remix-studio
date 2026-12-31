import { useTranslation } from 'react-i18next';
import { clampLoraStrength, RUNNER_LORA_LIMITS, runnerLoraValue } from '../../../lib/runnerLoras';
import { Icon, IconButton, Select, Slider, SuggestionChip, Text } from '../../../m3';
import type { JobLora, ModelConfig, WorkflowItem } from '../../../types';
import { useCopy } from '../../lib/useCopy';
import { CopyField } from '../../ui/CopyField';
import { NumberField } from '../../ui/NumberField';
import { StepCard, type StepDragProps } from './StepCard';

const { min: MIN_STRENGTH, max: MAX_STRENGTH, step: STRENGTH_STEP } = RUNNER_LORA_LIMITS.strength;
const ADD_COMMAND = 'remix-runner loras add https://civitai.com/models/…';

export interface RunnerLoraStepProps extends StepDragProps {
  item: WorkflowItem;
  /** The project's model, which says what LoRAs the user's runners have for it. */
  model?: ModelConfig;
  onRemove: (id: string) => void;
  onToggleDisable?: (id: string) => void;
  onChange: (item: WorkflowItem) => void;
  gridView?: boolean;
}

/**
 * LoRAs from the user's own Remix Runners. Like a library, each job takes one
 * of the step's LoRAs, so several multiply the combinations.
 */
export function RunnerLoraStep(props: RunnerLoraStepProps) {
  const { item, model, onChange } = props;
  const { t } = useTranslation();
  const copy = useCopy();
  const picked = item.runnerLora?.options ?? [];
  const offered = model?.loras?.items ?? [];
  const unpicked = offered.filter((lora) => !picked.some((other) => other.key === lora.key));
  const hasRoom = picked.length < RUNNER_LORA_LIMITS.options;
  const setPicked = (options: JobLora[]) => onChange({ ...item, value: runnerLoraValue(options), runnerLora: { options } });

  const pick = (key: string) => {
    const lora = offered.find((candidate) => candidate.key === key);
    if (lora) setPicked([...picked, { key: lora.key, name: lora.name, strength: clampLoraStrength(lora.strength) }]);
  };

  const isTaken = (key: string, strength: number, except?: number) =>
    picked.some((other, index) => index !== except && other.key === key && other.strength === strength);

  const setStrength = (position: number, value: number) => {
    const strength = clampLoraStrength(value);
    // The same LoRA twice at one strength would make the same job twice.
    if (isTaken(picked[position].key, strength, position)) return;
    setPicked(picked.map((lora, index) => (index === position ? { ...lora, strength } : lora)));
  };

  /** The same LoRA again at another strength, to compare the two. */
  const addStrength = (position: number) => {
    const lora = picked[position];
    let strength = lora.strength;
    do strength = clampLoraStrength(strength - 0.25);
    while (isTaken(lora.key, strength) && strength > MIN_STRENGTH);
    if (!isTaken(lora.key, strength)) setPicked([...picked.slice(0, position + 1), { ...lora, strength }, ...picked.slice(position + 1)]);
  };

  return (
    <StepCard
      {...props}
      icon="layers"
      tone="tertiary"
      label={t('v2.runners.loras.title')}
      disabled={item.disabled}
      extra={picked.length > 1 && <span className="v2-info-chip" data-tone="tertiary">{t('v2.runners.loras.onePerJob', { total: picked.length })}</span>}
      actions={
        <>
          {props.onToggleDisable && (
            <IconButton
              icon={item.disabled ? 'visibility_off' : 'visibility'}
              size="xs"
              label={item.disabled ? t('v2.projectEditor.workflow.enableItem', { defaultValue: 'Enable' }) : t('v2.projectEditor.workflow.disableItem', { defaultValue: 'Disable' })}
              tooltip
              onClick={() => props.onToggleDisable!(item.id)}
            />
          )}
          <IconButton icon="delete" size="xs" label={t('projectViewer.common.delete', { defaultValue: 'Delete' })} tooltip onClick={() => props.onRemove(item.id)} />
        </>
      }
    >
      <div className="flex flex-col gap-2">
        {picked.map((lora, position) => {
          const onRunner = offered.find((candidate) => candidate.key === lora.key);
          return (
            <div key={`${lora.key}-${position}`} className="v2-lora-card">
              <div className="flex items-center gap-2">
                <Text as="span" variant="label-large" emphasized className="min-w-0 flex-1 truncate" title={lora.name}>
                  {lora.name}
                </Text>
                {onRunner?.partial && <span className="v2-info-chip" title={t('v2.runners.loras.partialHint')}>{t('v2.runners.loras.partial')}</span>}
                {hasRoom && <IconButton icon="library_add" size="xs" label={t('v2.runners.loras.addStrength')} tooltip onClick={() => addStrength(position)} />}
                <IconButton icon="close" size="xs" label={t('v2.runners.loras.remove')} tooltip onClick={() => setPicked(picked.filter((_, index) => index !== position))} />
              </div>
              {model && !onRunner && (
                <div className="v2-notice" data-tone="warning">
                  <Icon name="warning" size={18} />
                  <Text variant="body-small">{t('v2.runners.loras.notOffered', { lora: lora.name, model: model.name })}</Text>
                </div>
              )}
              <div className="flex items-center gap-3">
                <Text as="span" variant="label-small" className="text-on-surface-variant">
                  {t('v2.runners.loras.strength')}
                </Text>
                <Slider className="flex-1" min={Math.min(0, lora.strength)} max={Math.max(2, lora.strength)} step={STRENGTH_STEP} value={lora.strength} onChange={(value) => setStrength(position, value)} aria-label={t('v2.runners.loras.strength')} />
                <NumberField aria-label={t('v2.runners.loras.strength')} value={lora.strength} onValueChange={(value) => setStrength(position, value)} min={MIN_STRENGTH} max={MAX_STRENGTH} step={STRENGTH_STEP} className="v2-scalar-field" />
              </div>
              {onRunner?.trigger && (
                <div className="flex min-w-0 flex-col items-start gap-1">
                  <Text variant="label-small" className="text-on-surface-variant">{t('v2.runners.loras.trigger')}</Text>
                  <SuggestionChip label={onRunner.trigger} icon="content_copy" title={t('v2.runners.loras.copyTrigger')} onClick={() => void copy(onRunner.trigger!)} />
                </div>
              )}
            </div>
          );
        })}
        {model?.loras && offered.length === 0 && (
          <>
            <Text variant="body-small" className="v2-dashed-note">{t('v2.runners.loras.none')}</Text>
            <CopyField value={ADD_COMMAND} />
          </>
        )}
        {picked.length === 0 && model && !model.loras && (
          <Text variant="body-small" className="v2-dashed-note">{t('v2.runners.loras.unsupported', { model: model.name })}</Text>
        )}
        {unpicked.length > 0 && hasRoom && (
          <Select
            variant="outlined"
            fullWidth
            aria-label={t('v2.runners.loras.choose')}
            placeholder={picked.length === 0 ? t('v2.runners.loras.choose') : t('v2.runners.loras.chooseMore')}
            value={null}
            onChange={pick}
            options={unpicked.map((lora) => ({ value: lora.key, label: lora.name, supportingText: lora.trigger }))}
          />
        )}
      </div>
    </StepCard>
  );
}
