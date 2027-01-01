import { useTranslation } from 'react-i18next';
import { Icon, Ripple, Select, Switch, Text, TextField } from '../../../m3';
import { DEFAULT_AUDIO_PROJECT_CONFIG, GEMINI_CATALOG_DEFAULT_VOICE, GEMINI_TTS_VOICES, parseAudioProjectConfig, resolveAudioGenerationKind, resolveSupportedOption, serializeAudioProjectConfig, type AudioProjectConfig, type AudioTtsProjectConfig, type Project, type Provider, type UltraHdrParams } from '../../../types';
import { useModelDescriptions } from '../../lib/modelDescriptions';
import { ChoiceChips, RatioGlyph, SettingField } from '../../ui/ChoiceChips';
import { ProviderLogo } from '../ProviderLogo';
import { DockChip, RunDock, type DraftsProgress } from './RunDock';
import { VoicePicker } from './VoicePicker';
import {
  DEFAULT_ULTRA_HDR_PARAMS,
  ULTRA_HDR_GAIN_MAP_QUALITIES,
  ULTRA_HDR_GAIN_MAP_SCALES,
  isBuiltInUltraHdrPreset,
  matchUltraHdrPreset,
  normalizeUltraHdrParams,
  ULTRA_HDR_PRESETS,
} from '../../../lib/ultra-hdr-params';
import { useHdrPresets } from '../ultra-hdr/useHdrPresets';

export interface SettingsPanelProps {
  localProject: Project;
  setLocalProject: (project: Project) => void;
  onUpdate: (project: Project) => void;
  providers: Provider[];
  selectedProviderId: string;
  selectedModelId: string;
  isSettingsCollapsed: boolean;
  setIsSettingsCollapsed: (collapsed: boolean) => void;
  queueCount: number;
  setQueueCount: (count: number) => void;
  combinationsCount: number;
  setIsModelSelectorOpen: (open: boolean) => void;
  workflowError: string | null;
  uploadingItemIds: Set<string>;
  onAddDraftsToQueue: () => void;
  isAddingDrafts: boolean;
  draftsProgress: DraftsProgress | null;
  /** The add-step button, shown on the dock. */
  addStep?: React.ReactNode;
}

type Voice = (typeof GEMINI_TTS_VOICES)[number];

/** Model and generation settings for image, video, text and audio projects. */
export function SettingsPanel(props: SettingsPanelProps) {
  const { localProject, providers, selectedProviderId, selectedModelId } = props;
  const { t } = useTranslation();
  const provider = providers.find((p) => p.id === selectedProviderId);
  const model = provider?.models.find((m) => m.id === selectedModelId);
  const hasModel = Boolean(selectedProviderId && selectedModelId && model);
  const description = useModelDescriptions()[selectedModelId];
  const isText = localProject.type === 'text';
  const isVideo = localProject.type === 'video';
  const frameRoles = model?.inputLimits?.image?.roles ?? [];
  const takesFrames = frameRoles.includes('first_frame') && frameRoles.includes('last_frame') && !frameRoles.includes('reference');
  // Enlarges one file: no shape, length or prompt of its own, and its sizes are scales.
  const upscales = model?.task === 'upscale';
  const isAudio = localProject.type === 'audio';
  const audioKind = resolveAudioGenerationKind(model);
  const audioConfig = isAudio ? parseAudioProjectConfig(localProject.systemPrompt, model) : DEFAULT_AUDIO_PROJECT_CONFIG;
  const isMusic = audioConfig.kind === 'remix-audio-music';
  const tts: AudioTtsProjectConfig | null = audioConfig.kind === 'remix-audio-tts' ? audioConfig : null;
  const catalogVoices = model?.options.voiceCatalog === 'gemini-prebuilt';
  const audioFormats = (model?.options.audioFormats || (audioKind === 'music' ? ['mp3'] : ['wav', 'mp3', 'aac'])) as Array<'wav' | 'mp3' | 'aac'>;
  const voices = model?.options.voices || [...GEMINI_TTS_VOICES];
  const primary = tts ? tts.speakers[0] : { name: 'Narrator', voice: 'Kore' as Voice };
  const secondary = tts?.speakers[1] ? tts.speakers[1] : { name: 'Speaker 2', voice: 'Puck' as Voice };

  const hdrPresets = useHdrPresets(Boolean(localProject.hdrEnabled) && !isText && !isVideo && !isAudio);
  const hdrDefaults = normalizeUltraHdrParams(localProject.hdrDefaultParams ?? DEFAULT_ULTRA_HDR_PARAMS, { customPresets: hdrPresets.custom });
  const hdrDefaultPreset = matchUltraHdrPreset(hdrDefaults, hdrPresets.custom, localProject.hdrDefaultParams?.preset);

  const set = (patch: Partial<Project>) => {
    const updated = { ...localProject, ...patch };
    props.setLocalProject(updated);
    props.onUpdate(updated);
  };
  const setAudio = (next: AudioProjectConfig) => set({ systemPrompt: serializeAudioProjectConfig(next), format: localProject.format || audioFormats[0] || (audioKind === 'music' ? 'mp3' : 'wav') });

  const ratios = (fallback: string[]) => (model?.options.aspectRatios || fallback).map((ratio) => ({ value: ratio, label: ratio, visual: <RatioGlyph ratio={ratio} /> }));

  const chips = !hasModel ? (
    <DockChip>{t('projectViewer.settings.selectModelToConfigure')}</DockChip>
  ) : isAudio ? (
    <>
      {audioConfig.kind === 'remix-audio-music' ? (
        <DockChip>{audioConfig.mode === 'instrumental' ? t('projectViewer.settings.instrumentalOnly') : t('projectViewer.settings.withLyrics')}</DockChip>
      ) : catalogVoices ? (
        <>
          <DockChip>{tts?.delivery === 'respond' ? t('projectViewer.settings.deliveryRespond') : t('projectViewer.settings.deliveryRead')}</DockChip>
          <DockChip>{primary.voice}</DockChip>
        </>
      ) : (
        <>
          <DockChip>{tts?.mode === 'multi' ? t('projectViewer.settings.multiSpeaker') : t('projectViewer.settings.singleSpeaker')}</DockChip>
          <DockChip>{tts?.mode === 'multi' ? `${primary.voice}/${secondary.voice}` : primary.voice}</DockChip>
        </>
      )}
      <DockChip>{localProject.format || audioFormats[0] || 'wav'}</DockChip>
    </>
  ) : isText ? (
    <>
      <DockChip>T={localProject.temperature ?? 0.7}</DockChip>
      <DockChip>{localProject.maxTokens ?? 2048} tok</DockChip>
    </>
  ) : isVideo ? (
    <>
      {!upscales && <DockChip>{localProject.aspectRatio || '16:9'}</DockChip>}
      <DockChip>{upscales ? resolveSupportedOption(localProject.resolution, model?.options.resolutions) : localProject.resolution || '720p'}</DockChip>
      {!upscales && <DockChip>{localProject.duration ?? 4}s</DockChip>}
      {model?.options.sounds && model.options.sounds.length > 0 && <DockChip>{t('projectViewer.settings.soundValue', { value: localProject.sound || 'on' })}</DockChip>}
      {takesFrames && localProject.singleFrame === 'end' && <DockChip>{t('projectViewer.settings.endFrame')}</DockChip>}
    </>
  ) : (
    <>
      {!upscales && <DockChip>{localProject.aspectRatio || '1:1'}</DockChip>}
      <DockChip>{upscales ? resolveSupportedOption(localProject.quality, model?.options.qualities) : localProject.quality || '1K'}</DockChip>
      <DockChip>{(localProject.format || 'png').toUpperCase()}</DockChip>
      {model?.options.stepsOptions && <DockChip>S={localProject.steps ?? (model.options.stepsOptions[0] || 20)}</DockChip>}
      {model?.options.guidanceOptions && <DockChip>G={localProject.guidance ?? (model.options.guidanceOptions[0] || 3.5)}</DockChip>}
    </>
  );

  const settings = (
    <div className="flex flex-col gap-4">
      <SettingField label={t('projectViewer.settings.aiModel')} hint={hasModel && description}>
        <button type="button" className="v2-model-button m3-focus-ring" data-attention={!hasModel ? '' : undefined} onClick={() => props.setIsModelSelectorOpen(true)}>
          <Ripple />
          <span className="flex min-w-0 flex-1 flex-col text-start">
            <Text as="span" variant="label-small" className="uppercase tracking-widest text-on-surface-variant">
              {provider?.name || t('projectViewer.settings.selectProvider')}
            </Text>
            <Text as="span" variant="title-small" emphasized className="truncate">
              {model?.name || t('projectViewer.settings.selectModel')}
            </Text>
          </span>
          <Icon name="swap_horiz" />
        </button>
      </SettingField>

      {!hasModel ? (
        <div className="v2-notice" data-tone="warning">
          <Icon name="info" />
          <div className="flex flex-col gap-1">
            <Text variant="label-large">{t('projectViewer.settings.modelOptionsHidden')}</Text>
            <Text variant="body-small">{t('projectViewer.settings.chooseModelHint')}</Text>
          </div>
        </div>
      ) : isVideo ? (
        <>
          {!upscales && (
            <SettingField label={t('projectViewer.settings.aspectRatio')}>
              <ChoiceChips stacked value={localProject.aspectRatio || model?.options.aspectRatios?.[0] || '16:9'} onChange={(aspectRatio) => set({ aspectRatio })} options={ratios(['16:9', '9:16', '1:1'])} />
            </SettingField>
          )}
          <SettingField label={upscales ? t('v2.runners.upscale.scale') : t('projectViewer.settings.resolution')} hint={upscales ? t('v2.runners.upscale.hint') : undefined}>
            <ChoiceChips value={(upscales ? resolveSupportedOption(localProject.resolution, model?.options.resolutions) : localProject.resolution) || model?.options.resolutions?.[0] || '720p'} onChange={(resolution) => set({ resolution })} options={(model?.options.resolutions || ['720p', '1080p']).map((value) => ({ value }))} />
          </SettingField>
          {!upscales && (
            <SettingField label={t('projectViewer.settings.durationSeconds')}>
              <ChoiceChips value={localProject.duration ?? (model?.options.durations?.[0] || 4)} onChange={(duration) => set({ duration })} options={(model?.options.durations || [4, 6, 8]).map((value) => ({ value, label: `${value}s` }))} />
            </SettingField>
          )}
          {takesFrames && (
            <SettingField label={t('projectViewer.settings.singleFrame')}>
              <ChoiceChips
                value={localProject.singleFrame || 'start'}
                onChange={(singleFrame) => set({ singleFrame: singleFrame as 'start' | 'end' })}
                options={[
                  { value: 'start', label: t('projectViewer.settings.startFrame') },
                  { value: 'end', label: t('projectViewer.settings.endFrame') },
                ]}
              />
            </SettingField>
          )}
          {model?.options.sounds && model.options.sounds.length > 0 && (
            <SettingField label={t('projectViewer.settings.sound')}>
              <ChoiceChips value={localProject.sound || 'on'} onChange={(sound) => set({ sound })} options={model.options.sounds.map((value) => ({ value }))} />
            </SettingField>
          )}
        </>
      ) : isAudio ? (
        <>
          {catalogVoices && tts ? (
            <>
              <SettingField label={t('projectViewer.settings.delivery')}>
                <ChoiceChips
                  value={tts.delivery || 'read'}
                  onChange={(delivery) => setAudio({ ...tts, mode: 'single', speakers: [primary], delivery: delivery as 'read' | 'respond' })}
                  options={[
                    { value: 'read', label: t('projectViewer.settings.deliveryRead') },
                    { value: 'respond', label: t('projectViewer.settings.deliveryRespond') },
                  ]}
                />
              </SettingField>
              <VoicePicker
                providerId={selectedProviderId}
                label={t('projectViewer.settings.voice')}
                value={primary.voice}
                onChange={(voice) => setAudio({ ...tts, mode: 'single', speakers: [{ ...primary, voice: voice || GEMINI_CATALOG_DEFAULT_VOICE }] })}
              />
            </>
          ) : audioConfig.kind === 'remix-audio-music' ? (
            <SettingField label={t('projectViewer.settings.musicMode')}>
              <ChoiceChips
                value={audioConfig.mode}
                onChange={(mode) => setAudio({ kind: 'remix-audio-music', mode: mode as 'with-lyrics' | 'instrumental' })}
                options={[
                  { value: 'with-lyrics', label: t('projectViewer.settings.withLyrics') },
                  { value: 'instrumental', label: t('projectViewer.settings.instrumentalOnly') },
                ]}
              />
            </SettingField>
          ) : (
            <>
              <SettingField label={t('projectViewer.settings.outputMode')}>
                <ChoiceChips
                  value={tts?.mode || 'single'}
                  onChange={(mode) => setAudio(mode === 'multi' ? { kind: 'remix-audio-tts', mode: 'multi', speakers: [primary, secondary] } : { kind: 'remix-audio-tts', mode: 'single', speakers: [primary] })}
                  options={[
                    { value: 'single', label: t('projectViewer.settings.singleSpeaker') },
                    ...(model?.options.supportsMultiSpeaker !== false ? [{ value: 'multi', label: t('projectViewer.settings.multiSpeaker') }] : []),
                  ]}
                />
              </SettingField>
              {tts?.mode === 'multi' && (
                <div className="grid grid-cols-2 gap-2">
                  <TextField variant="outlined" label={t('projectViewer.settings.speakerOneName')} value={primary.name} onValueChange={(v) => setAudio({ kind: 'remix-audio-tts', mode: 'multi', speakers: [{ ...primary, name: v || 'Speaker 1' }, secondary] })} />
                  <TextField variant="outlined" label={t('projectViewer.settings.speakerTwoName')} value={secondary.name} onValueChange={(v) => setAudio({ kind: 'remix-audio-tts', mode: 'multi', speakers: [primary, { ...secondary, name: v || 'Speaker 2' }] })} />
                </div>
              )}
              <div className="grid grid-cols-2 gap-2">
                <Select
                  variant="outlined"
                  label={tts?.mode === 'multi' ? t('projectViewer.settings.speakerOneVoice') : t('projectViewer.settings.voice')}
                  value={primary.voice}
                  onChange={(v) => setAudio({ kind: 'remix-audio-tts', mode: tts?.mode || 'single', speakers: [{ ...primary, voice: v as Voice }, tts?.mode === 'multi' ? secondary : undefined] } as AudioProjectConfig)}
                  options={voices.map((v) => ({ value: v, label: v }))}
                />
                {tts?.mode === 'multi' && (
                  <Select
                    variant="outlined"
                    label={t('projectViewer.settings.speakerTwoVoice')}
                    value={secondary.voice}
                    onChange={(v) => setAudio({ kind: 'remix-audio-tts', mode: 'multi', speakers: [primary, { ...secondary, voice: v as Voice }] })}
                    options={voices.map((v) => ({ value: v, label: v }))}
                  />
                )}
              </div>
            </>
          )}
          <SettingField label={t('projectViewer.settings.format')}>
            <ChoiceChips value={localProject.format || audioFormats[0] || 'wav'} onChange={(format) => set({ format })} options={audioFormats.map((value) => ({ value }))} />
          </SettingField>
        </>
      ) : isText ? (
        <>
          <TextField
            variant="outlined"
            multiline
            rows={3}
            maxRows={10}
            label={t('projectViewer.settings.systemPrompt')}
            placeholder={t('projectViewer.settings.systemPromptPlaceholder')}
            value={localProject.systemPrompt || ''}
            onValueChange={(systemPrompt) => set({ systemPrompt })}
            fullWidth
          />
          <SettingField label={t('projectViewer.settings.temperature')}>
            <ChoiceChips value={localProject.temperature ?? 0.7} onChange={(temperature) => set({ temperature })} options={(model?.options.temperatures || [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0]).map((value) => ({ value }))} />
          </SettingField>
          <SettingField label={t('projectViewer.settings.maxTokens')}>
            <ChoiceChips value={localProject.maxTokens ?? 2048} onChange={(maxTokens) => set({ maxTokens })} options={(model?.options.maxTokenOptions || [256, 512, 1024, 2048, 4096, 8192]).map((value) => ({ value, label: value >= 1024 ? `${value / 1024}K` : String(value) }))} />
          </SettingField>
        </>
      ) : (
        <>
          {!upscales && (
            <SettingField label={t('projectViewer.settings.aspectRatio')}>
              <ChoiceChips stacked value={localProject.aspectRatio || model?.options.aspectRatios?.[0] || '1024x1024'} onChange={(aspectRatio) => set({ aspectRatio })} options={ratios(['1:1', '4:3', '3:4', '16:9', '9:16', '2:3', '3:2'])} />
            </SettingField>
          )}
          <SettingField label={upscales ? t('v2.runners.upscale.scale') : t('projectViewer.settings.quality')} hint={upscales ? t('v2.runners.upscale.hint') : undefined}>
            <ChoiceChips value={(upscales ? resolveSupportedOption(localProject.quality, model?.options.qualities) : localProject.quality) || model?.options.qualities?.[0] || 'standard'} onChange={(quality) => set({ quality })} options={(model?.options.qualities || ['standard', 'hd']).map((value) => ({ value }))} />
          </SettingField>
          {model?.options.backgrounds && model.options.backgrounds.length > 0 && (
            <SettingField label={t('projectViewer.settings.background')}>
              <ChoiceChips value={localProject.background || model.options.backgrounds[0]} onChange={(background) => set({ background })} options={model.options.backgrounds.map((value) => ({ value }))} />
            </SettingField>
          )}
          <SettingField label={t('projectViewer.settings.format')}>
            <ChoiceChips value={localProject.format || 'png'} onChange={(format) => set({ format: format as Project['format'] })} options={['png', 'jpeg', 'webp'].map((value) => ({ value }))} />
          </SettingField>
          {model?.options.stepsOptions && model.options.stepsOptions.length > 0 && (
            <SettingField label={t('v2.projectEditor.settings.steps')}>
              <ChoiceChips value={localProject.steps ?? (model.options.stepsOptions[0] || 20)} onChange={(steps) => set({ steps })} options={model.options.stepsOptions.map((value) => ({ value }))} />
            </SettingField>
          )}
          {model?.options.guidanceOptions && model.options.guidanceOptions.length > 0 && (
            <SettingField label={t('v2.projectEditor.settings.guidance')}>
              <ChoiceChips value={localProject.guidance ?? (model.options.guidanceOptions[0] || 3.5)} onChange={(guidance) => set({ guidance })} options={model.options.guidanceOptions.map((value) => ({ value }))} />
            </SettingField>
          )}
          <SettingField label="Ultra HDR">
            <Switch
              label={t('ultraHdr.workflowEnableLabel')}
              supportingText={t('ultraHdr.workflowEnableHint')}
              checked={!!localProject.hdrEnabled}
              onChange={() => {
                const nextEnabled = !localProject.hdrEnabled;
                const nextDefault: UltraHdrParams = localProject.hdrDefaultParams ?? DEFAULT_ULTRA_HDR_PARAMS;
                set({ hdrEnabled: nextEnabled, hdrDefaultParams: nextDefault });
              }}
            />
            {localProject.hdrEnabled && (
              <div className="mt-2">
                <ChoiceChips
                  aria-label={t('ultraHdr.presetsLabel')}
                  value={hdrDefaultPreset}
                  onChange={(preset) => {
                    const look = isBuiltInUltraHdrPreset(preset) ? ULTRA_HDR_PRESETS[preset] : hdrPresets.custom.find((p) => p.id === preset);
                    if (look) set({ hdrDefaultParams: { ...hdrDefaults, ...look, preset } });
                  }}
                  options={[
                    ...hdrPresets.options.map((p) => ({ value: p.id, label: p.label })),
                    ...(hdrDefaultPreset === 'custom' ? [{ value: 'custom', label: t('ultraHdr.presets.custom'), disabled: true }] : []),
                  ]}
                />
              </div>
            )}
          </SettingField>
          {localProject.hdrEnabled && (
            <SettingField label={t('ultraHdr.gainMapLabel')} hint={t('ultraHdr.gainMapDefaultsHint')}>
              <div className="flex flex-col gap-2">
                <ChoiceChips
                  aria-label={t('ultraHdr.gainMapQuality')}
                  value={hdrDefaults.gainMapQuality}
                  onChange={(gainMapQuality) => set({ hdrDefaultParams: { ...hdrDefaults, gainMapQuality } })}
                  options={ULTRA_HDR_GAIN_MAP_QUALITIES.map((q) => ({ value: q as number, label: `Q${q}` }))}
                />
                <ChoiceChips
                  aria-label={t('ultraHdr.gainMapScale')}
                  value={hdrDefaults.gainMapScale}
                  onChange={(gainMapScale) => set({ hdrDefaultParams: { ...hdrDefaults, gainMapScale } })}
                  options={ULTRA_HDR_GAIN_MAP_SCALES.map((sc) => ({
                    value: sc as number,
                    label: sc === 1 ? t('ultraHdr.gainMapScaleFull') : t('ultraHdr.gainMapScaleFraction', { n: sc }),
                  }))}
                />
              </div>
            </SettingField>
          )}
        </>
      )}

      <SettingField label={t('projectViewer.settings.workflowOptions')}>
        <Switch label={t('projectViewer.settings.shuffleWorkflow')} supportingText={t('projectViewer.settings.randomizeOrder')} checked={!!localProject.shuffle} onChange={() => set({ shuffle: !localProject.shuffle })} />
      </SettingField>
    </div>
  );

  return (
    <RunDock
      title={model?.name || t('projectViewer.settings.selectModel')}
      leading={provider ? <ProviderLogo type={provider.type} size={18} /> : undefined}
      chips={
        <>
          {provider && <DockChip>{provider.name}</DockChip>}
          {chips}
          {localProject.hdrEnabled && !isText && !isVideo && !isAudio && (
            <DockChip tone="tertiary">Ultra HDR</DockChip>
          )}
          {localProject.shuffle && (
            <DockChip tone="tertiary">
              <Icon name="shuffle" size={12} /> {t('projectViewer.settings.shuffle')}
            </DockChip>
          )}
        </>
      }
      attention={!hasModel}
      collapsed={props.isSettingsCollapsed}
      onToggle={() => props.setIsSettingsCollapsed(!props.isSettingsCollapsed)}
      settings={settings}
      queueCount={props.queueCount}
      setQueueCount={props.setQueueCount}
      combinationsCount={props.combinationsCount}
      notice={!hasModel ? { tone: 'warning', text: t('projectViewer.settings.selectProviderAndModel') } : props.workflowError ? { tone: 'error', text: props.workflowError } : null}
      onAdd={props.onAddDraftsToQueue}
      addDisabled={localProject.workflow.length === 0 || props.uploadingItemIds.size > 0 || !hasModel || props.isAddingDrafts}
      uploading={props.uploadingItemIds.size > 0}
      isAddingDrafts={props.isAddingDrafts}
      draftsProgress={props.draftsProgress}
      addStep={props.addStep}
    />
  );
}
