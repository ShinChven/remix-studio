import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Button, Dialog, List, ListItem, Text } from '../../../m3';
import type { UltraHdrCustomPreset, UltraHdrLook } from '../../../types';
import { ULTRA_HDR_PRESET_NAME_MAX, sameUltraHdrLook } from '../../../lib/ultra-hdr-params';
import { ActionMenu } from '../../ui/ActionMenu';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { PromptDialog } from '../../ui/PromptDialog';
import { useToast } from '../../ui/useToast';
import type { useHdrPresets } from './useHdrPresets';

type Presets = ReturnType<typeof useHdrPresets>;

/** One line summing up a look: boost, threshold, ramp and color protection. */
export function lookSummary(look: UltraHdrLook, t: TFunction): string {
  return t('ultraHdr.lookSummary', {
    stops: look.stops.toFixed(1),
    knee: look.knee.toFixed(2),
    curve: look.curve.toFixed(1),
    sat: look.sat === 0 ? t('ultraHdr.valueMono') : look.sat.toFixed(2),
  });
}

/** Asks for a name and saves the current look as a new preset. */
export function SaveHdrPresetDialog({ open, look, presets, onSaved, onClose }: {
  open: boolean;
  look: UltraHdrLook;
  presets: Presets;
  onSaved: (preset: UltraHdrCustomPreset) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  return (
    <PromptDialog
      open={open}
      icon="bookmark_add"
      title={t('ultraHdr.presetSaveTitle')}
      description={lookSummary(look, t)}
      label={t('ultraHdr.presetName')}
      maxLength={ULTRA_HDR_PRESET_NAME_MAX}
      confirmLabel={t('ultraHdr.presetSave')}
      onConfirm={async (name) => {
        try {
          const preset = await presets.create({ name, ...look });
          toast.success(t('ultraHdr.presetSaved', { name: preset.name }));
          onSaved(preset);
        } catch (err: any) {
          toast.error(err?.message || t('ultraHdr.presetSaveFailed'));
          throw err;
        }
      }}
      onClose={onClose}
    />
  );
}

/** Lists the user's own presets to rename, replace with the current look, or delete. */
export function ManageHdrPresetsDialog({ open, look, presets, onClose }: {
  open: boolean;
  look: UltraHdrLook;
  presets: Presets;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [renaming, setRenaming] = useState<UltraHdrCustomPreset | null>(null);
  const [deleting, setDeleting] = useState<UltraHdrCustomPreset | null>(null);

  const replaceLook = async (preset: UltraHdrCustomPreset) => {
    try {
      await presets.update(preset.id, look);
      toast.success(t('ultraHdr.presetUpdated', { name: preset.name }));
    } catch (err: any) {
      toast.error(err?.message || t('ultraHdr.presetSaveFailed'));
    }
  };

  return (
    <>
      <Dialog
        open={open && !renaming && !deleting}
        onClose={onClose}
        icon="bookmarks"
        headline={t('ultraHdr.presetManageTitle')}
        maxWidth={560}
        describeContent={false}
        actions={<Button variant="text" onClick={onClose}>{t('ultraHdr.presetDone')}</Button>}
      >
        <div className="flex flex-col gap-3">
          <Text variant="body-medium" className="text-on-surface-variant">
            {t('ultraHdr.presetManageHint')}
          </Text>
          {presets.custom.length === 0 ? (
            <Text variant="body-medium" className="v2-hdr-presets__empty">{t('ultraHdr.presetNone')}</Text>
          ) : (
            <List className="v2-hdr-presets">
              {presets.custom.map((preset) => (
                <ListItem
                  key={preset.id}
                  leadingIcon="bookmark"
                  headline={preset.name}
                  supportingText={lookSummary(preset, t)}
                  trailing={
                    <ActionMenu
                      label={t('ultraHdr.presetActions', { name: preset.name })}
                      items={[
                        { key: 'rename', icon: 'edit', label: t('ultraHdr.presetRename'), onSelect: () => setRenaming(preset) },
                        {
                          key: 'replace',
                          icon: 'tune',
                          label: t('ultraHdr.presetReplaceLook'),
                          supportingText: lookSummary(look, t),
                          disabled: sameUltraHdrLook(preset, look),
                          onSelect: () => void replaceLook(preset),
                        },
                        { key: 'delete', icon: 'delete', label: t('ultraHdr.presetDelete'), danger: true, divider: true, onSelect: () => setDeleting(preset) },
                      ]}
                    />
                  }
                />
              ))}
            </List>
          )}
        </div>
      </Dialog>

      <PromptDialog
        open={!!renaming}
        icon="edit"
        title={t('ultraHdr.presetRenameTitle')}
        label={t('ultraHdr.presetName')}
        initialValue={renaming?.name ?? ''}
        maxLength={ULTRA_HDR_PRESET_NAME_MAX}
        confirmLabel={t('ultraHdr.presetRename')}
        onConfirm={async (name) => {
          if (!renaming) return;
          try {
            await presets.update(renaming.id, { name });
          } catch (err: any) {
            toast.error(err?.message || t('ultraHdr.presetSaveFailed'));
            throw err;
          }
        }}
        onClose={() => setRenaming(null)}
      />

      <ConfirmDialog
        open={!!deleting}
        tone="danger"
        title={t('ultraHdr.presetDeleteTitle', { name: deleting?.name ?? '' })}
        message={t('ultraHdr.presetDeleteMessage')}
        confirmLabel={t('ultraHdr.presetDelete')}
        onConfirm={async () => {
          if (!deleting) return;
          try {
            await presets.remove(deleting.id);
          } catch (err: any) {
            toast.error(err?.message || t('ultraHdr.presetDeleteFailed'));
          }
        }}
        onClose={() => setDeleting(null)}
      />
    </>
  );
}
