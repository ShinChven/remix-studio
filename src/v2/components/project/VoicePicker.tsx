import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Select, type SelectOption } from '../../../m3';
import { fetchProviderVoices, type ProviderVoice } from '../../../api';

/** Speaker's own voice, for speech translation. */
export const MATCH_SPEAKER_VOICE = '__match_speaker__';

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

/** Catalog language codes are full locales (`ja-JP`); match on the language. */
function speaksLanguage(voice: ProviderVoice, language: string): boolean {
  const base = (code: string) => code.toLowerCase().split('-')[0];
  return Boolean(voice.languageCode) && base(voice.languageCode!) === base(language);
}

export interface VoicePickerProps {
  providerId: string;
  label: string;
  /** The chosen voice ID, or null for the speaker's own voice. */
  value: string | null;
  onChange: (voice: string | null) => void;
  /** Offers the speaker's own voice as the first choice. */
  allowMatchSpeaker?: boolean;
  /** Lists voices that speak this BCP-47 language first. */
  preferLanguage?: string;
}

/** A searchable picker over a provider's prebuilt voice catalog. */
export function VoicePicker({ providerId, label, value, onChange, allowMatchSpeaker, preferLanguage }: VoicePickerProps) {
  const { t } = useTranslation();
  const catalog = useVoiceCatalog(providerId);

  const options = useMemo(() => {
    const list: SelectOption[] = [];
    if (allowMatchSpeaker) {
      list.push({
        value: MATCH_SPEAKER_VOICE,
        label: t('projectViewer.settings.matchSpeakerVoice'),
        supportingText: t('projectViewer.settings.matchSpeakerVoiceHint'),
        icon: 'record_voice_over',
      });
    }
    const voices = catalog.status === 'ready' ? catalog.voices : [];
    // Target-language voices first, then the named voices (Kore, Puck, …)
    // ahead of the numbered persona voices, so a name search finds the name.
    const rank = (voice: ProviderVoice) => (preferLanguage && speaksLanguage(voice, preferLanguage) ? 0 : voice.id.includes('-') ? 2 : 1);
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
  }, [allowMatchSpeaker, catalog, preferLanguage, t, value]);

  const supportingText = catalog.status === 'loading'
    ? t('projectViewer.settings.voicesLoading')
    : catalog.status === 'error'
      ? t('projectViewer.settings.voicesFailed')
      : t('projectViewer.settings.voiceCount', { count: catalog.voices.length });

  return (
    <Select
      variant="outlined"
      label={label}
      value={value ?? (allowMatchSpeaker ? MATCH_SPEAKER_VOICE : null)}
      onChange={(next) => onChange(next === MATCH_SPEAKER_VOICE ? null : next)}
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
