import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Select, type SelectOption } from '../../../m3';
import { fetchProviderVoices, type ProviderVoice } from '../../../api';

type CatalogState = { status: 'loading' } | { status: 'ready'; voices: ProviderVoice[] } | { status: 'error' };

const catalogs = new Map<string, Promise<ProviderVoice[]>>();

function loadCatalog(providerId: string): Promise<ProviderVoice[]> {
  let catalog = catalogs.get(providerId);
  if (!catalog) {
    catalog = fetchProviderVoices(providerId).then((result) => result.voices || []);
    catalog.catch(() => catalogs.delete(providerId));
    catalogs.set(providerId, catalog);
  }
  return catalog;
}

function useVoiceCatalog(providerId: string): CatalogState {
  const [state, setState] = useState<CatalogState>({ status: 'loading' });
  useEffect(() => {
    let active = true;
    setState({ status: 'loading' });
    loadCatalog(providerId).then(
      (voices) => active && setState({ status: 'ready', voices }),
      () => active && setState({ status: 'error' }),
    );
    return () => {
      active = false;
    };
  }, [providerId]);
  return state;
}

function describeVoice(voice: ProviderVoice): string {
  return [voice.languageCode, voice.gender, voice.accent, voice.persona]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join(' · ');
}


export interface VoicePickerProps {
  providerId: string;
  label: string;
  /** The chosen voice ID. */
  value: string;
  onChange: (voice: string) => void;
}

/** A searchable picker over a provider's prebuilt voice catalog. */
export function VoicePicker({ providerId, label, value, onChange }: VoicePickerProps) {
  const { t } = useTranslation();
  const catalog = useVoiceCatalog(providerId);

  const options = useMemo(() => {
    const list: SelectOption[] = [];
    const voices = catalog.status === 'ready' ? catalog.voices : [];
    // Named voices (Kore, Puck, …) ahead of the numbered persona voices, so a
    // name search finds the name.
    const rank = (voice: ProviderVoice) => (voice.id.includes('-') ? 1 : 0);
    const ordered = [...voices].sort((a, b) => rank(a) - rank(b)
      || (a.languageCode || '').localeCompare(b.languageCode || '')
      || (a.displayName || a.id).localeCompare(b.displayName || b.id, undefined, { numeric: true }));
    for (const voice of ordered) {
      list.push({
        value: voice.id,
        label: voice.displayName || voice.id,
        supportingText: describeVoice(voice) || undefined,
        keywords: [voice.id, voice.description, voice.regionCode, voice.pitch].filter(Boolean).join(' '),
      });
    }
    // Keep the saved voice choosable while the catalog loads or if it left the catalog.
    if (value && !list.some((option) => option.value === value)) list.push({ value, label: value });
    return list;
  }, [catalog, value]);

  const supportingText = catalog.status === 'loading'
    ? t('projectViewer.settings.voicesLoading')
    : catalog.status === 'error'
      ? t('projectViewer.settings.voicesFailed')
      : t('projectViewer.settings.voiceCount', { count: catalog.voices.length });

  return (
    <Select
      variant="outlined"
      label={label}
      value={value}
      onChange={onChange}
      options={options}
      searchable
      searchPlaceholder={t('projectViewer.settings.searchVoices')}
      emptyText={t('projectViewer.settings.noVoicesMatch')}
      supportingText={supportingText}
      error={catalog.status === 'error'}
      errorText={supportingText}
      fullWidth
    />
  );
}
