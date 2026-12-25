import { useTranslation } from 'react-i18next';
import { Button, Icon, Slider, Text } from '../../../m3';
import type { UltraHdrEncoding, UltraHdrParams } from '../../../types';
import {
  ULTRA_HDR_GAIN_MAP_QUALITIES,
  ULTRA_HDR_GAIN_MAP_SCALES,
  ULTRA_HDR_PARAM_RANGES,
  type UltraHdrParamKey,
} from '../../../lib/ultra-hdr-params';
import { formatBytes } from '../../lib/format';
import { ActionMenu } from '../../ui/ActionMenu';
import { ChoiceChips } from '../../ui/ChoiceChips';
import { HDR_STATUS, type HdrItemStatus } from './status';
import type { HdrPresetOption } from './useHdrPresets';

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
  compact?: boolean;
  status: HdrItemStatus;
  error?: string;
  rawPurged: boolean;
  params: UltraHdrParams;
  /** A change made here is still on its way to the database. */
  dirty: boolean;
  saving: boolean;
  generating: boolean;
  batchBusy: boolean;
  downloading: boolean;
  selectedCount: number;
  presets: HdrPresetOption[];
  /** One of the user's presets the current look was edited from, which can take the edits. */
  editedPreset?: { id: string; name: string };
  /** Size of the stored full-resolution gain map, when there is one. */
  gainMapSize?: number;
  onPreset: (id: string) => void;
  onParam: (key: UltraHdrParamKey, value: number) => void;
  onEncoding: (key: keyof UltraHdrEncoding, value: number) => void;
  onSavePreset: () => void;
  onUpdatePreset: (id: string) => void;
  onManagePresets: () => void;
  /** Makes the gain map from the image's saved settings. */
  onGenerate: () => void;
  /** Enqueues gain map generation for all currently selected items. */
  onGenerateSelected: () => void;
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
        <section className="v2-hdr-status" data-tone={meta.tone}>
          <Icon name={meta.icon} size={20} className="v2-hdr-status__icon" />
          <div className="v2-hdr-status__text">
            <Text variant="title-small" emphasized>
              {t(meta.labelKey)}
            </Text>
            <Text variant="body-small" className="text-on-surface-variant">
              {t(meta.hintKey, { error: props.error || '—' })}
            </Text>
          </div>
        </section>

        {props.rawPurged && (
          <div className="v2-notice" data-tone="warning">
            <Icon name="info" size={18} />
            <Text variant="body-small">{t('ultraHdr.rawPurgedWarning')}</Text>
          </div>
        )}

        <section className="v2-hdr-section">
          <div className="v2-hdr-section__head">
            <Text as="h2" variant="label-large" className="v2-hdr-section__title">
              {t('ultraHdr.presetsLabel')}
            </Text>
            <ActionMenu
              label={t('ultraHdr.presetMenu')}
              icon="bookmarks"
              size="xs"
              items={[
                { key: 'save', icon: 'bookmark_add', label: t('ultraHdr.presetSaveAs'), onSelect: props.onSavePreset },
                {
                  key: 'update',
                  icon: 'bookmark_manager',
                  label: t('ultraHdr.presetUpdate', { name: props.editedPreset?.name ?? '' }),
                  hidden: !props.editedPreset,
                  onSelect: () => props.editedPreset && props.onUpdatePreset(props.editedPreset.id),
                },
                { key: 'manage', icon: 'bookmarks', label: t('ultraHdr.presetManage'), divider: true, onSelect: props.onManagePresets },
              ]}
            />
          </div>
          <ChoiceChips
            aria-label={t('ultraHdr.presetsLabel')}
            value={params.preset ?? 'custom'}
            onChange={(id) => id !== 'custom' && props.onPreset(id)}
            options={[
              ...props.presets.map((p) => ({ value: p.id, label: p.label })),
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

        <section className="v2-hdr-section">
          <Text as="h2" variant="label-large" className="v2-hdr-section__title">
            {t('ultraHdr.gainMapLabel')}
          </Text>
          <div className="v2-hdr-param">
            <Text id="v2-hdr-gm-quality" variant="label-large">
              {t('ultraHdr.gainMapQuality')}
            </Text>
            <ChoiceChips
              aria-label={t('ultraHdr.gainMapQuality')}
              value={params.gainMapQuality}
              onChange={(v) => props.onEncoding('gainMapQuality', v)}
              options={ULTRA_HDR_GAIN_MAP_QUALITIES.map((q) => ({ value: q as number, label: `Q${q}` }))}
            />
            <Text variant="body-small" className="v2-hdr-param__hint">
              {t('ultraHdr.gainMapQualityHint')}
            </Text>
          </div>
          <div className="v2-hdr-param">
            <Text id="v2-hdr-gm-scale" variant="label-large">
              {t('ultraHdr.gainMapScale')}
            </Text>
            <ChoiceChips
              aria-label={t('ultraHdr.gainMapScale')}
              value={params.gainMapScale}
              onChange={(v) => props.onEncoding('gainMapScale', v)}
              options={ULTRA_HDR_GAIN_MAP_SCALES.map((sc) => ({
                value: sc as number,
                label: sc === 1 ? t('ultraHdr.gainMapScaleFull') : t('ultraHdr.gainMapScaleFraction', { n: sc }),
              }))}
            />
            <Text variant="body-small" className="v2-hdr-param__hint">
              {t('ultraHdr.gainMapScaleHint')}
            </Text>
          </div>
          {props.gainMapSize != null && (
            <Text variant="body-small" className="v2-hdr-param__hint">
              {t('ultraHdr.gainMapStored', { size: formatBytes(props.gainMapSize) })}
            </Text>
          )}
        </section>
      </div>

      <footer className="v2-hdr-inspector__actions">
        <Button
          variant="filled"
          icon="auto_awesome"
          fullWidth={!props.compact}
          className="v2-hdr-inspector__generate"
          loading={props.selectedCount > 0 ? props.generating : props.saving}
          disabled={props.selectedCount > 0 ? (props.generating || props.saving) : (!canGenerate || (inFlight && !dirty))}
          onClick={props.selectedCount > 0 ? props.onGenerateSelected : props.onGenerate}
        >
          {props.selectedCount > 0
            ? t('ultraHdr.generateSelected', { count: props.selectedCount })
            : inFlight && !dirty
              ? t(meta.labelKey)
              : t('ultraHdr.generateCurrent')}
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
              ...(props.selectedCount > 0
                ? [
                    {
                      key: 'generate-current',
                      icon: 'auto_awesome',
                      label: t('ultraHdr.generateCurrentItem'),
                      disabled: props.saving || props.generating || !canGenerate || (inFlight && !dirty),
                      onSelect: props.onGenerate,
                    },
                  ]
                : []),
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
