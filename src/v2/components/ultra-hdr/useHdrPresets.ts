import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import {
  createUltraHdrPreset,
  deleteUltraHdrPreset,
  getUltraHdrPresets,
  updateUltraHdrPreset,
  type UltraHdrPresetInput,
} from '../../../api';
import type { UltraHdrCustomPreset } from '../../../types';
import { isBuiltInUltraHdrPreset, ULTRA_HDR_PRESET_IDS } from '../../../lib/ultra-hdr-params';
import { useAsyncData } from '../../lib/useAsyncData';

const NONE: UltraHdrCustomPreset[] = [];

export interface HdrPresetOption {
  id: string;
  label: string;
  custom: boolean;
}

/**
 * The user's own Ultra HDR presets, kept current when the assistant, an MCP client or another tab
 * edits them, with the calls that change them. Nothing loads while `enabled` is false.
 */
export function useHdrPresets(enabled = true) {
  const { t } = useTranslation();
  const { data, setData, reload } = useAsyncData(() => getUltraHdrPresets().then((res) => res.custom), [], {
    enabled,
    live: (event) => event.resource === 'hdr_preset',
    initial: NONE,
  });
  const custom = data ?? NONE;

  const create = useCallback(async (input: UltraHdrPresetInput) => {
    const preset = await createUltraHdrPreset(input);
    setData((prev) => [...(prev ?? []).filter((p) => p.id !== preset.id), preset]);
    return preset;
  }, [setData]);

  const update = useCallback(async (id: string, input: UltraHdrPresetInput) => {
    const preset = await updateUltraHdrPreset(id, input);
    setData((prev) => (prev ?? []).map((p) => (p.id === preset.id ? preset : p)));
    return preset;
  }, [setData]);

  const remove = useCallback(async (id: string) => {
    await deleteUltraHdrPreset(id);
    setData((prev) => (prev ?? []).filter((p) => p.id !== id));
  }, [setData]);

  /** Every preset to choose from: the built-in ones, then the user's own. */
  const options: HdrPresetOption[] = [
    ...ULTRA_HDR_PRESET_IDS.map((id) => ({ id, label: t(`ultraHdr.presets.${id}`), custom: false })),
    ...custom.map((p) => ({ id: p.id, label: p.name, custom: true })),
  ];

  /** A preset's display name, or the "Custom" label for values that match none. */
  const labelOf = (id?: string) => {
    if (id && isBuiltInUltraHdrPreset(id)) return t(`ultraHdr.presets.${id}`);
    return custom.find((p) => p.id === id)?.name ?? t('ultraHdr.presets.custom');
  };

  return { custom, options, labelOf, create, update, remove, reload };
}
