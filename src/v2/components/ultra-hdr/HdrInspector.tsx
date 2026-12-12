import { useTranslation } from 'react-i18next';
import { Button, Icon, Slider, Text } from '../../../m3';
import type { UltraHdrParams } from '../../../types';
import {
  ULTRA_HDR_PARAM_RANGES,
  ULTRA_HDR_PRESET_IDS,
  type UltraHdrBuiltInPresetId,
  type UltraHdrParamKey,
} from '../../../lib/ultra-hdr-params';
import { ActionMenu } from '../../ui/ActionMenu';
import { ChoiceChips } from '../../ui/ChoiceChips';
import { HDR_STATUS, type HdrItemStatus } from './status';

const PARAM_ORDER: UltraHdrParamKey[] = ['stops', 'knee', 'curve', 'sat'];

export function formatHdrParam(key: UltraHdrParamKey, value: number, mono: string): string {
  switch (key) {
    case 'stops':
      return `+${value.toFixed(1)} EV · ${(2 ** value).toFixed(1)}×`;
    case 'knee':
      return value.toFixed(2);
    case 'curve':
      return value.toFixed(1);
    case 'sat':
      return value === 0 ? mono : value.toFixed(2);
  }
}

export interface HdrInspectorProps {
  status: HdrItemStatus;
  error?: string;
  rawPurged: boolean;
  params: UltraHdrParams;
  dirty: boolean;
  saving: boolean;
  batchBusy: boolean;
  downloading: boolean;
  selectedCount: number;
  onPreset: (id: UltraHdrBuiltInPresetId) => void;
  onParam: (key: UltraHdrParamKey, value: number) => void;
  onRevert: () => void;
  onSave: (generate: boolean) => void;
  onApplyBatch: () => void;
  onDownload: () => void;
  onClear: () => void;
}

/** Right-hand (or, on narrow windows, lower) panel: status of the current image, look and fine-tuning. */
export function HdrInspector(props: HdrInspectorProps) {
  const { t } = useTranslation();
  const { status, params, dirty } = props;
  const meta = HDR_STATUS[status];
  const inFlight = status === 'pending' || status === 'processing';
  // Generating again only makes sense when the gain map is missing, out of date or failed.
  const canGenerate = dirty || status === 'unset' || status === 'stale' || status === 'failed';
  const mono = t('ultraHdr.valueMono');

  return (
    <div className="v2-hdr-inspector">
      <div className="v2-hdr-inspector__scroll">
        <section className="v2-hdr-status" data-tone={dirty ? 'warning' : meta.tone}>
          <Icon name={dirty ? 'edit' : meta.icon} size={20} className="v2-hdr-status__icon" />
          <div className="v2-hdr-status__text">
            <Text variant="title-small" emphasized>
              {dirty ? t('ultraHdr.unsaved') : t(meta.labelKey)}
            </Text>
            <Text variant="body-small" className="text-on-surface-variant">
              {dirty ? t('ultraHdr.unsavedHint') : t(meta.hintKey, { error: props.error || '—' })}
            </Text>
          </div>
          {dirty && (
            <Button variant="text" size="xs" onClick={props.onRevert}>
              {t('ultraHdr.revert')}
            </Button>
          )}
        </section>

        {props.rawPurged && (
          <div className="v2-notice" data-tone="warning">
            <Icon name="info" size={18} />
            <Text variant="body-small">{t('ultraHdr.rawPurgedWarning')}</Text>
          </div>
        )}

        <section className="v2-hdr-section">
          <Text as="h2" variant="label-large" className="v2-hdr-section__title">
            {t('ultraHdr.presetsLabel')}
          </Text>
          <ChoiceChips
            aria-label={t('ultraHdr.presetsLabel')}
            value={params.preset ?? 'custom'}
            onChange={(id) => id !== 'custom' && props.onPreset(id as UltraHdrBuiltInPresetId)}
            options={[
              ...ULTRA_HDR_PRESET_IDS.map((id) => ({ value: id as string, label: t(`ultraHdr.presets.${id}`) })),
              ...(params.preset === 'custom' ? [{ value: 'custom', label: t('ultraHdr.presets.custom') }] : []),
            ]}
          />
        </section>

        <section className="v2-hdr-section">
          <Text as="h2" variant="label-large" className="v2-hdr-section__title">
            {t('ultraHdr.adjustLabel')}
          </Text>
          {PARAM_ORDER.map((key) => {
            const range = ULTRA_HDR_PARAM_RANGES[key];
            const labelId = `v2-hdr-param-${key}`;
            return (
              <div key={key} className="v2-hdr-param">
                <div className="v2-hdr-param__head">
                  <Text id={labelId} variant="label-large">
                    {t(`ultraHdr.param.${key}`)}
                  </Text>
                  <span className="v2-hdr-param__value">{formatHdrParam(key, params[key], mono)}</span>
                </div>
                <Slider
                  aria-labelledby={labelId}
                  min={range.min}
                  max={range.max}
                  step={range.step}
                  value={params[key]}
                  formatValue={(v) => formatHdrParam(key, v, mono)}
                  onChange={(v) => props.onParam(key, v)}
                />
                <Text variant="body-small" className="v2-hdr-param__hint">
                  {t(`ultraHdr.param.${key}Hint`)}
                </Text>
              </div>
            );
          })}
        </section>
      </div>

      <footer className="v2-hdr-inspector__actions">
        <Button
          variant="filled"
          icon="auto_awesome"
          fullWidth
          loading={props.saving}
          disabled={!canGenerate || (inFlight && !dirty)}
          onClick={() => props.onSave(true)}
        >
          {inFlight && !dirty ? t(meta.labelKey) : t('ultraHdr.saveAndEnqueue')}
        </Button>
        <div className="v2-hdr-inspector__row">
          <Button variant="tonal" icon="library_add_check" loading={props.batchBusy} onClick={props.onApplyBatch} className="v2-hdr-inspector__grow">
            {props.selectedCount > 0 ? t('ultraHdr.applyToSelected', { count: props.selectedCount }) : t('ultraHdr.applyToAll')}
          </Button>
          <ActionMenu
            label={t('ultraHdr.moreActions')}
            variant="tonal"
            placement="top-end"
            items={[
              { key: 'save', icon: 'save', label: t('ultraHdr.saveOnly'), disabled: !dirty || props.saving, onSelect: () => props.onSave(false) },
              { key: 'download', icon: 'download', label: t('ultraHdr.downloadSingle'), disabled: props.downloading, onSelect: props.onDownload },
              {
                key: 'clear',
                icon: 'hdr_off',
                divider: true,
                danger: true,
                label: props.selectedCount > 0 ? t('ultraHdr.clearSelected', { count: props.selectedCount }) : t('ultraHdr.clearHdr'),
                disabled: props.selectedCount === 0 && status === 'unset',
                onSelect: props.onClear,
              },
            ]}
          />
        </div>
      </footer>
    </div>
  );
}
