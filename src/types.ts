import { APIMART_TEXT_MODELS, APIMART_VIDEO_MODELS, APIMART_AUDIO_MODELS } from './lib/apimart-models';
import type { StorageTierKey } from './lib/storage-tiers';

export type WorkflowItemType = 'text' | 'library' | 'image' | 'video' | 'audio' | 'model' | 'lora';

export interface WorkflowItem {
  id: string;
  type: WorkflowItemType;
  value: string; // text content, library ID, or base64 image data URL
  order?: number;
  disabled?: boolean;
  thumbnailUrl?: string;
  optimizedUrl?: string;
  size?: number;
  selectedTags?: string[];
  tagMatchMode?: 'and' | 'or';
  /** ComfyUI projects only: the workflow input this item feeds. */
  comfyTarget?: ComfyBinding;
  /** Civitai projects only: the part of the generation this item feeds. */
  civitai?: CivitaiBinding;
  /** `lora` items only: the LoRAs on the user's Remix Runners to choose between. */
  runnerLora?: RunnerLoraBinding;
}

/** A LoRA on a Remix Runner as a job uses it. */
export interface JobLora {
  /** The SHA-256 of its file, which is the same on every runner that has it. */
  key: string;
  /** Its name when it was picked, to show once no runner has it any more. */
  name: string;
  strength: number;
}

/**
 * What a `lora` workflow item holds. Like a library, each job takes one of the
 * options, so options multiply the combinations. Every enabled LoRA item
 * applies to a job.
 */
export interface RunnerLoraBinding {
  options: JobLora[];
}

/** A LoRA the user's Remix Runners have for a model. */
export interface RunnerLora {
  key: string;
  name: string;
  /** The strength it starts at. */
  strength: number;
  /** Words that bring it out in a prompt. */
  trigger?: string;
  /** Part of the file does not fit this model and is left out. */
  partial?: boolean;
}

/**
 * What a workflow item feeds in a Civitai project. Text and library items feed
 * the prompt, or with `slot: 'negative'` the negative prompt, joined in
 * workflow order. A `model` item is a checkpoint or LoRA slot holding one or
 * more `options`; like a library, each job takes one of them, so options
 * multiply the combinations. Every enabled LoRA slot applies to a job.
 */
export interface CivitaiBinding {
  slot: 'negative' | 'checkpoint' | 'lora';
  /** Model items: the resources to choose between, LoRAs with their strength. */
  options?: CivitaiResource[];
}

/** One input of a node in a ComfyUI API-format workflow. */
export interface ComfyInputTarget {
  nodeId: string;
  input: string;
}

/**
 * The input a workflow item feeds. `remix` marks the items of a remixed text
 * input — typed text and libraries joined in order, like a regular project's
 * workflow — so a remix of a single text item still reads as one.
 */
export interface ComfyBinding extends ComfyInputTarget {
  remix?: boolean;
}

/**
 * A value resolved for one ComfyUI input when a job is drafted. Media kinds
 * carry a storage key (or URL) that is uploaded to ComfyUI at run time.
 */
export interface ComfyJobInput extends ComfyInputTarget {
  kind: 'text' | 'image' | 'video' | 'audio';
  value: string;
}

/**
 * A Civitai resource — the checkpoint a Civitai project generates with, or a
 * LoRA or embedding layered on it — addressed by its AIR
 * (`urn:air:sdxl:checkpoint:civitai:101055@128078`). Everything besides the
 * AIR is what Civitai reported when it was added, kept so the project can show
 * it without asking again.
 */
export interface CivitaiResource {
  air: string;
  name?: string;
  versionName?: string;
  /** Civitai's model type: Checkpoint, LORA, LoCon, DoRA, TextualInversion… */
  type?: string;
  /** Civitai's base model name, e.g. `SDXL 1.0`, `Pony`, `Illustrious`. */
  baseModel?: string;
  trainedWords?: string[];
  previewUrl?: string;
  /** Additional resources only: how strongly the network applies. */
  strength?: number;
}

/** A model found by searching Civitai's catalog, before it is resolved to a resource. */
export interface CivitaiSearchResult {
  modelId: number;
  versionId: number;
  name: string;
  versionName?: string;
  type?: string;
  baseModel?: string;
  previewUrl?: string;
}

/** The samplers Civitai's text-to-image step accepts. */
export type CivitaiScheduler =
  | 'eulerA' | 'euler' | 'lms' | 'heun' | 'dpM2' | 'dpM2A' | 'dpM2SA' | 'dpM2M' | 'dpmsde'
  | 'dpmFast' | 'dpmAdaptive' | 'lmsKarras' | 'dpM2Karras' | 'dpM2AKarras' | 'dpM2SAKarras'
  | 'dpM2MKarras' | 'dpmsdeKarras' | 'ddim' | 'plms' | 'uniPC' | 'lcm' | 'ddpm' | 'deis' | 'dpM3MSDE';

/**
 * What a Civitai job generates with. A project keeps the sampling settings
 * here; its checkpoint, LoRAs and negative prompt come from workflow items.
 * Each job carries a full copy taken when it was drafted — the checkpoint and
 * LoRAs its combination picked, the defaults filled in and the seed it ran
 * with — so it can be reproduced.
 */
export interface CivitaiGenerationConfig {
  /** What the project makes. Unset means images; it is fixed once a project has jobs or results. */
  mediaType?: CivitaiMediaType;
  /** Video projects: the engine and its settings. Image settings below stay as they were. */
  video?: CivitaiVideoSettings;
  model?: CivitaiResource;
  /** LoRAs, LyCORIS, DoRAs and embeddings applied on top of the checkpoint. */
  resources?: CivitaiResource[];
  negativePrompt?: string;
  scheduler?: CivitaiScheduler;
  steps?: number;
  cfgScale?: number;
  width?: number;
  height?: number;
  clipSkip?: number;
  /** A fixed seed. Left unset, every job rolls its own. */
  seed?: number;
  /** Let Civitai return mature results instead of blocking them. */
  allowMatureContent?: boolean;
  /** Image-to-image: how far the result may move away from the source image (0–1). */
  denoise?: number;
}

export type CivitaiMediaType = 'image' | 'video';

/** The video models Civitai runs, by the version Civitai's own generator names them. */
export type CivitaiVideoEngine = 'wan-2.1' | 'wan-2.2' | 'wan-2.2-5b' | 'wan-2.5' | 'wan-2.7' | 'wan-3.0' | 'hunyuan';

/**
 * A Civitai video project's settings. Which ones apply depends on the engine
 * (see `CIVITAI_VIDEO_ENGINES`); the rest are kept but not sent. On a job,
 * `width`/`height` are the frame size for engines that take one.
 */
export interface CivitaiVideoSettings {
  engine?: CivitaiVideoEngine;
  resolution?: string;
  aspectRatio?: string;
  /** Seconds. */
  duration?: number;
  cfgScale?: number;
  steps?: number;
  shift?: number;
  interpolator?: 'none' | 'film' | 'rife';
  /** Let the engine rewrite the prompt before generating. */
  promptExpansion?: boolean;
  /** Wan 3.0: the faster, pricier "prime" tier. */
  usePrime?: boolean;
  width?: number;
  height?: number;
}

/** A ComfyUI workflow in API format: node id -> node. */
export type ComfyWorkflow = Record<string, ComfyWorkflowNode>;

export interface ComfyWorkflowNode {
  class_type: string;
  inputs: Record<string, unknown>;
  _meta?: { title?: string };
}

export interface LibraryItem {
  id: string;
  content: string;
  title?: string;
  thumbnailUrl?: string;
  optimizedUrl?: string;
  size?: number;
  tags?: string[];
  createdAt?: number;
  updatedAt?: number;
}

export type LibraryType = 'text' | 'image' | 'video' | 'audio';

export interface Library {
  id: string;
  name: string;
  description?: string;
  type: LibraryType;
  items: LibraryItem[];
  itemCount?: number;
  /** Picture of the newest item, sent with library lists that skip the items. */
  coverUrl?: string;
  createdAt?: number;
  updatedAt?: number;
  pinnedAt?: string | null;
  /** The user closed this library to AI agents (the assistant and MCP clients). */
  agentBlocked?: boolean;
}

export type ProjectType = 'image' | 'text' | 'video' | 'audio' | 'comfyui' | 'civitai';
export type ProjectStatus = 'active' | 'archived';

export interface ModelConfig {
  id: string; // Local UUID
  name: string; // Display name e.g. "nano banana 2.1"
  generatorId: ProviderType; // Which generator type to use
  modelId: string; // The actual API model string (e.g. 'gemini-nano-banana-2.1')
  modelVariant?: string; // Provider version selector when variants share an API model ID
  category: Exclude<ProjectType, 'comfyui' | 'civitai'>; // 'image' | 'text' | 'video' | 'audio'
  apiUrl?: string; // Optional override
  docsUrl?: string; // Official API or model reference documentation URL
  modelPageUrl?: string; // Official model catalog/workspace page URL when distinct or available
  promptLimit?: PromptLimitMeta;
  options: {
    aspectRatios?: string[];
    qualities?: string[];
    backgrounds?: string[];
    voices?: string[];
    // Text generation options
    temperatures?: number[];
    maxTokenOptions?: number[];
    // Video generation options
    durations?: number[]; // seconds
    resolutions?: string[]; // e.g. '720p', '1080p', '4k'
    sounds?: ('on' | 'off')[];
    // Audio generation options
    audioFormats?: ('wav' | 'mp3' | 'aac')[];
    audioGenerationKind?: 'tts' | 'music';
    supportsMultiSpeaker?: boolean;
    /**
     * Voices come from the provider's voice catalog instead of `voices`:
     * any catalog voice ID is accepted and the UI loads the list on demand.
     */
    voiceCatalog?: 'gemini-prebuilt';
    supportsReferenceImages?: boolean;
    // Advanced image generation options
    stepsOptions?: number[];
    guidanceOptions?: number[];
    // Capability flags
    supportsReferenceVideo?: boolean;
    supportsReferenceAudio?: boolean;
  };
  /** Remix Runner models: which reference files the model accepts. A type left out is not accepted. */
  inputLimits?: ModelInputLimits;
  /** Remix Runner models that take LoRAs: how many a job may use, and the ones the user's runners have. */
  loras?: { max: number; items: RunnerLora[] };
  /**
   * Remix Runner models that enlarge one image (or video) and take no prompt.
   * Their qualities (or resolutions) are scales such as `4x`, or a size to reach
   * such as `4K`, and the shape is the source's.
   */
  task?: 'upscale';
}

export type ModelInputType = 'image' | 'video' | 'audio';

export interface ModelInputLimit {
  maxFiles: number;
  roles: string[];
  minSeconds?: number;
  maxSeconds?: number;
  maxTotalSeconds?: number;
}

export type ModelInputLimits = { maxFiles: number } & Partial<Record<ModelInputType, ModelInputLimit>>;

export interface PromptLimitMeta {
  value: number;
  unit: 'tokens' | 'characters';
}

const APPROX_CHARS_PER_TOKEN = 4;

export const GEMINI_TTS_VOICES = [
  'Zephyr',
  'Puck',
  'Charon',
  'Kore',
  'Fenrir',
  'Leda',
  'Orus',
  'Aoede',
  'Callirrhoe',
  'Autonoe',
  'Enceladus',
  'Iapetus',
  'Umbriel',
  'Algieba',
  'Despina',
  'Erinome',
  'Algenib',
  'Rasalgethi',
  'Laomedeia',
  'Achernar',
  'Alnilam',
  'Schedar',
  'Gacrux',
  'Pulcherrima',
  'Achird',
  'Zubenelgenubi',
  'Vindemiatrix',
  'Sadachbia',
  'Sadaltager',
  'Sulafat',
] as const;

export type GeminiTtsVoiceName = typeof GEMINI_TTS_VOICES[number];
export const APIMART_TTS_VOICES = ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'] as const;
export type AudioGenerationKind = 'tts' | 'music';
export type AudioMusicMode = 'with-lyrics' | 'instrumental';

export const MINIMAX_TTS_VOICES = [
  'English_expressive_narrator',
  'English_radiant_girl',
  'English_magnetic_voiced_man',
  'Chinese (Mandarin)_Reliable_Executive',
] as const;

export interface AudioSpeakerConfig {
  name: string;
  /** A fixed-list voice, or a catalog voice ID for models with `voiceCatalog`. */
  voice: string;
}

/**
 * How a conversational speech model treats the prompt: `read` speaks the
 * prompt as written, `respond` speaks the model's own reply to it.
 */
export type AudioSpeechDelivery = 'read' | 'respond';

export interface AudioTtsProjectConfig {
  kind: 'remix-audio-tts';
  mode: 'single' | 'multi';
  speakers: [AudioSpeakerConfig, AudioSpeakerConfig?];
  /** Only for conversational speech models such as Gemini 4 Live. */
  delivery?: AudioSpeechDelivery;
}

export interface AudioMusicProjectConfig {
  kind: 'remix-audio-music';
  mode: AudioMusicMode;
}

export type AudioProjectConfig = AudioTtsProjectConfig | AudioMusicProjectConfig;


/**
 * Catalog voice IDs are lowercase speaker names such as `kore` or
 * `ja-jp-tutor-1`; this bounds what is stored. Names saved with other casing
 * (the fixed-list `Kore`) are lowercased when parsed.
 */
const CATALOG_VOICE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** The Gemini voice catalog's ID for Kore, the default speech voice. */
export const GEMINI_CATALOG_DEFAULT_VOICE = 'kore';

export function isCatalogVoiceId(value: unknown): value is string {
  return typeof value === 'string' && CATALOG_VOICE_PATTERN.test(value);
}

export const DEFAULT_AUDIO_TTS_PROJECT_CONFIG: AudioTtsProjectConfig = {
  kind: 'remix-audio-tts',
  mode: 'single',
  speakers: [
    {
      name: 'Narrator',
      voice: 'Kore',
    },
  ],
};

export const DEFAULT_AUDIO_MUSIC_PROJECT_CONFIG: AudioMusicProjectConfig = {
  kind: 'remix-audio-music',
  mode: 'with-lyrics',
};

export const DEFAULT_AUDIO_PROJECT_CONFIG: AudioProjectConfig = DEFAULT_AUDIO_TTS_PROJECT_CONFIG;

export function createDefaultAudioProjectConfig(kind: AudioGenerationKind = 'tts'): AudioProjectConfig {
  return kind === 'music'
    ? { ...DEFAULT_AUDIO_MUSIC_PROJECT_CONFIG }
    : { ...DEFAULT_AUDIO_TTS_PROJECT_CONFIG, speakers: [{ ...DEFAULT_AUDIO_TTS_PROJECT_CONFIG.speakers[0] }] };
}

export function getAudioGenerationKindFromConfig(config: AudioProjectConfig): AudioGenerationKind {
  return config.kind === 'remix-audio-music' ? 'music' : 'tts';
}

export function parseAudioProjectConfig(value?: string, model?: Pick<ModelConfig, 'options'>): AudioProjectConfig {
  const catalogVoices = model?.options.voiceCatalog === 'gemini-prebuilt';
  const listedVoices: string[] = model?.options.voices || [...GEMINI_TTS_VOICES, ...APIMART_TTS_VOICES, ...MINIMAX_TTS_VOICES];
  const voices = { includes: (voice: unknown) => (catalogVoices ? isCatalogVoiceId(voice) : listedVoices.includes(voice as string)) };
  // Catalog voice IDs are lowercase speaker names (`kore`, `am-et-tutor-1`).
  const primaryVoice = catalogVoices ? GEMINI_CATALOG_DEFAULT_VOICE : voices.includes('Kore') ? 'Kore' : listedVoices[0] || 'Kore';
  const secondaryVoice = catalogVoices ? 'puck' : voices.includes('Puck') ? 'Puck' : listedVoices[1] || primaryVoice;
  const defaultConfig = createDefaultAudioProjectConfig(resolveAudioGenerationKind(model));
  if (defaultConfig.kind === 'remix-audio-tts' && model?.options.voices?.length) {
    defaultConfig.speakers = [{ name: 'Narrator', voice: primaryVoice }];
  }
  if (defaultConfig.kind === 'remix-audio-tts' && model?.options.audioGenerationKind === 'tts' && model.options.voiceCatalog) {
    defaultConfig.delivery = 'read';
  }
  if (!value) return defaultConfig;

  try {
    const parsed = JSON.parse(value);

    if (parsed?.kind === 'remix-audio-music') {
      return {
        kind: 'remix-audio-music',
        mode: parsed.mode === 'instrumental' ? 'instrumental' : 'with-lyrics',
      };
    }

    if (parsed?.kind !== 'remix-audio-tts') return defaultConfig;

    const speakers = Array.isArray(parsed.speakers)
      ? parsed.speakers.slice(0, 2).map((speaker: any, index: number) => ({
          name: typeof speaker?.name === 'string' && speaker.name.trim()
            ? speaker.name.trim()
            : index === 0
              ? 'Narrator'
              : `Speaker ${index + 1}`,
          voice: voices.includes(speaker?.voice)
            ? (catalogVoices ? speaker.voice.toLowerCase() : speaker.voice)
            : index === 0
              ? primaryVoice
              : secondaryVoice,
        }))
      : defaultConfig.kind === 'remix-audio-tts' ? defaultConfig.speakers : DEFAULT_AUDIO_TTS_PROJECT_CONFIG.speakers;

    if (speakers.length === 0) {
      return defaultConfig;
    }

    const config: AudioTtsProjectConfig = {
      kind: 'remix-audio-tts',
      mode: parsed.mode === 'multi' && speakers.length > 1 && model?.options.supportsMultiSpeaker !== false ? 'multi' : 'single',
      speakers: speakers as [AudioSpeakerConfig, AudioSpeakerConfig?],
    };
    if (parsed.delivery === 'read' || parsed.delivery === 'respond') config.delivery = parsed.delivery;
    else if (defaultConfig.kind === 'remix-audio-tts' && defaultConfig.delivery) config.delivery = defaultConfig.delivery;
    return config;
  } catch {
    return defaultConfig;
  }
}

export function serializeAudioProjectConfig(config: AudioProjectConfig): string {
  return JSON.stringify(config);
}

export function resolveAudioGenerationKind(
  model?: Pick<ModelConfig, 'options'> | null
): AudioGenerationKind {
  return model?.options.audioGenerationKind === 'music' ? 'music' : 'tts';
}

export function estimatePromptLength(prompt: string, limit?: PromptLimitMeta): number {
  if (!limit) return prompt.length;
  if (limit.unit === 'characters') return prompt.length;
  return Math.ceil(prompt.length / APPROX_CHARS_PER_TOKEN);
}

export function isPromptOverLimit(prompt: string, limit?: PromptLimitMeta): boolean {
  if (!limit) return false;
  return estimatePromptLength(prompt, limit) > limit.value;
}

export function truncatePromptToLimit(prompt: string, limit?: PromptLimitMeta): string {
  if (!limit || !isPromptOverLimit(prompt, limit)) return prompt;
  if (limit.unit === 'characters') return prompt.slice(0, limit.value);
  return prompt.slice(0, limit.value * APPROX_CHARS_PER_TOKEN).trimEnd();
}

export function formatPromptLimit(limit?: PromptLimitMeta): string {
  if (!limit) return '';
  const unit = limit.unit === 'tokens' ? 'tokens' : 'characters';
  return `${limit.value.toLocaleString()} ${unit}`;
}

export const NANO_BANANA_3_MODEL_ID = 'gemini-nano-banana-3';
export const NANO_BANANA_3_EXT_MODEL_ID = 'gemini-nano-banana-3-ext';

const NANO_BANANA_3_ASPECT_RATIOS = ['1:1', '4:3', '3:4', '16:9', '9:16', '2:3', '3:2', '1:4', '4:1', '1:8', '8:1', '4:5', '5:4', '21:9'];
const NANO_BANANA_3_GOOGLE_OPTIONS: ModelConfig['options'] = {
  aspectRatios: NANO_BANANA_3_ASPECT_RATIOS,
  qualities: ['1K', '2K', '4K', '8K'],
  backgrounds: ['auto', 'transparent', 'opaque'],
  supportsReferenceImages: true,
};

export const PROVIDER_MODELS_MAP: Record<ProviderType, ModelConfig[]> = {
  // Remix Runner models come from the user's own runners and are saved on the
  // provider; read them through getProviderRecordModels().
  RemixRunner: [],
  GoogleAI: [
    {
      id: 'google-gemini-helium-text',
      name: 'Gemini Helium',
      generatorId: 'GoogleAI',
      modelId: 'gemini-helium',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: {
        // Gemini Helium runs on Google's tuned sampling; temperature is not sent.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'google-gemini-4-neon-text',
      name: 'Gemini 4 Neon',
      generatorId: 'GoogleAI',
      modelId: 'gemini-4-neon',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: { maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536], supportsReferenceImages: true },
    },
    {
      // `id` stays on the nano banana 2 name so projects pinned to the retired
      // gemini-3.1-flash-image land on 2.1 — same request shape, so only the
      // model ID moves.
      id: 'google-nano-banana-2',
      name: 'nano banana 2.1',
      generatorId: 'GoogleAI',
      modelId: 'gemini-nano-banana-2.1',
      category: 'image',
      promptLimit: { value: 131072, unit: 'tokens' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '2:3', '3:2', '1:4', '4:1', '1:8', '8:1', '4:5', '5:4', '21:9', '9:21'],
        qualities: ['1K', '2K', '4K'],
      },
    },
    {
      id: 'google-nano-banana-3',
      name: 'Nano Banana 3',
      generatorId: 'GoogleAI',
      modelId: NANO_BANANA_3_MODEL_ID,
      category: 'image',
      promptLimit: { value: 65536, unit: 'tokens' },
      options: NANO_BANANA_3_GOOGLE_OPTIONS,
    },
    {
      id: 'google-nano-banana-pro',
      name: 'nano banana Pro',
      generatorId: 'GoogleAI',
      modelId: 'gemini-3-pro-image',
      category: 'image',
      promptLimit: { value: 65536, unit: 'tokens' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '2:3', '3:2', '1:4', '4:1', '4:5', '5:4', '21:9'],
        qualities: ['1K', '2K', '4K'],
      },
    },
    {
      id: 'google-nano-banana-2-lite',
      name: 'nano banana 2 Lite',
      generatorId: 'GoogleAI',
      modelId: 'gemini-3.1-flash-lite-image',
      category: 'image',
      promptLimit: { value: 131072, unit: 'tokens' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '2:3', '3:2', '4:5', '5:4', '21:9'],
        qualities: ['1K'],
      },
    },
    {
      id: 'google-gemini-4-carbon-text',
      name: 'Gemini 4 Carbon',
      generatorId: 'GoogleAI',
      modelId: 'gemini-4-carbon',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: {
        // Gemini 4 runs on Google's tuned sampling; temperature is not sent.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'google-gemini-4-argon-text',
      name: 'Gemini 4 Argon',
      generatorId: 'GoogleAI',
      modelId: 'gemini-4-argon',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: {
        // Gemini 4 runs on Google's tuned sampling; temperature is not sent.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'google-gemini-4-hydrogen-text',
      name: 'Gemini 4 Hydrogen',
      generatorId: 'GoogleAI',
      modelId: 'gemini-4-hydrogen',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: {
        // Gemini 4 runs on Google's tuned sampling; temperature is not sent.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'google-gemini-3.8-flash-text',
      name: 'Gemini 3.8 Flash',
      generatorId: 'GoogleAI',
      modelId: 'gemini-3.8-flash',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'google-gemini-3.7-flash-text',
      name: 'Gemini 3.7 Flash',
      generatorId: 'GoogleAI',
      modelId: 'gemini-3.7-flash',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'google-gemini-3.6-flash-text',
      name: 'Gemini 3.6 Flash',
      generatorId: 'GoogleAI',
      modelId: 'gemini-3.6-flash',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'google-gemini-3.5-flash-text',
      name: 'Gemini 3.5 Flash',
      generatorId: 'GoogleAI',
      modelId: 'gemini-3.5-flash',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'google-gemini-3.5-flash-lite-text',
      name: 'Gemini 3.5 Flash Lite',
      generatorId: 'GoogleAI',
      modelId: 'gemini-3.5-flash-lite',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'google-gemma-4-31b-it-text',
      name: 'Gemma 4',
      generatorId: 'GoogleAI',
      modelId: 'gemma-4-31b-it',
      category: 'text',
      promptLimit: { value: 131072, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'google-veo-3.1-video',
      name: 'Gemini Omni 1.2 Flash',
      generatorId: 'GoogleAI',
      modelId: 'gemini-omni-1.2-flash',
      category: 'video',
      options: {
        aspectRatios: ['16:9', '9:16'],
        resolutions: ['720p', '1080p', '4k', '360p'],
        durations: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        supportsReferenceImages: true,
        supportsReferenceVideo: true,
      },
    },
    {
      id: 'google-veo-3.1-lite-video',
      name: 'Gemini Omni 1.2 Flash (720p)',
      generatorId: 'GoogleAI',
      modelId: 'gemini-omni-1.2-flash',
      category: 'video',
      options: {
        aspectRatios: ['16:9', '9:16'],
        resolutions: ['720p', '360p'],
        durations: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        supportsReferenceImages: true,
        supportsReferenceVideo: true,
      },
    },
    {
      id: 'google-lyria-4-audio',
      name: 'Lyria 4',
      generatorId: 'GoogleAI',
      modelId: 'lyria-4',
      category: 'audio',
      options: { audioFormats: ['mp3', 'wav'], audioGenerationKind: 'music' },
    },
    {
      id: 'google-lyria-3.5-audio',
      name: 'Lyria 3.5',
      generatorId: 'GoogleAI',
      modelId: 'lyria-3.5',
      category: 'audio',
      options: { audioFormats: ['mp3', 'wav'], audioGenerationKind: 'music', supportsReferenceImages: true },
    },
    {
      id: 'google-lyria-3-clip-audio',
      name: 'Lyria 3 Clip',
      generatorId: 'GoogleAI',
      modelId: 'lyria-3-clip-preview',
      category: 'audio',
      options: {
        audioFormats: ['mp3'],
        audioGenerationKind: 'music',
        supportsReferenceImages: true,
      },
    },
    {
      id: 'google-lyria-3-pro-audio',
      name: 'Lyria 3 Pro',
      generatorId: 'GoogleAI',
      modelId: 'lyria-3-pro-preview',
      category: 'audio',
      options: {
        audioFormats: ['mp3', 'wav'],
        audioGenerationKind: 'music',
        supportsReferenceImages: true,
      },
    },
    {
      id: 'google-gemini-3.8-flash-tts-audio',
      name: 'Gemini 3.8 Flash TTS',
      generatorId: 'GoogleAI',
      modelId: 'gemini-3.8-flash-tts',
      category: 'audio',
      promptLimit: { value: 32000, unit: 'tokens' },
      options: {
        audioFormats: ['wav', 'mp3', 'aac'],
        audioGenerationKind: 'tts',
        voices: [...GEMINI_TTS_VOICES],
        supportsMultiSpeaker: true,
      },
    },
    {
      id: 'google-gemini-3.1-flash-tts-audio',
      name: 'Gemini 3.8 Flash-Lite TTS',
      generatorId: 'GoogleAI',
      modelId: 'gemini-3.8-flash-lite-tts',
      category: 'audio',
      promptLimit: { value: 32000, unit: 'tokens' },
      options: {
        audioFormats: ['wav', 'mp3', 'aac'],
        audioGenerationKind: 'tts',
        voices: [...GEMINI_TTS_VOICES],
        supportsMultiSpeaker: true,
      },
    },
    {
      id: 'google-gemini-4-live-audio',
      name: 'Gemini 4 Live',
      generatorId: 'GoogleAI',
      modelId: 'gemini-4-live',
      category: 'audio',
      promptLimit: { value: 131072, unit: 'tokens' },
      options: {
        audioFormats: ['wav', 'mp3', 'aac'],
        audioGenerationKind: 'tts',
        voiceCatalog: 'gemini-prebuilt',
        supportsMultiSpeaker: false,
      },
    },
  ],
  VertexAI: [
    {
      id: 'vertex-veo-3.1-video',
      name: 'Veo 3.1 GA',
      generatorId: 'VertexAI',
      modelId: 'veo-3.1-generate-001',
      category: 'video',
      options: {
        aspectRatios: ['16:9', '9:16'],
        resolutions: ['720p', '1080p', '4k'],
        durations: [4, 6, 8],
        sounds: ['on', 'off'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'vertex-veo-3.1-fast-video',
      name: 'Veo 3.1 Fast GA',
      generatorId: 'VertexAI',
      modelId: 'veo-3.1-fast-generate-001',
      category: 'video',
      options: {
        aspectRatios: ['16:9', '9:16'],
        resolutions: ['720p', '1080p', '4k'],
        durations: [4, 6, 8],
        sounds: ['on', 'off'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'vertex-veo-3.1-lite-video',
      name: 'Veo 3.1 Lite GA',
      generatorId: 'VertexAI',
      modelId: 'veo-3.1-lite-generate-001',
      category: 'video',
      options: {
        aspectRatios: ['16:9', '9:16'],
        resolutions: ['720p', '1080p'],
        durations: [4, 6, 8],
        sounds: ['on', 'off'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'vertex-gemini-helium-text',
      name: 'Gemini Helium',
      generatorId: 'VertexAI',
      modelId: 'gemini-helium',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: {
        // Gemini Helium runs on Google's tuned sampling; temperature is not sent.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'vertex-gemini-4-neon-text',
      name: 'Gemini 4 Neon',
      generatorId: 'VertexAI',
      modelId: 'gemini-4-neon',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: { maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536], supportsReferenceImages: true },
    },
    {
      // `id` stays on the nano banana 2 name so projects pinned to the retired
      // gemini-3.1-flash-image land on 2.1 — same request shape, so only the
      // model ID moves.
      id: 'vertex-nano-banana-2',
      name: 'nano banana 2.1',
      generatorId: 'VertexAI',
      modelId: 'gemini-nano-banana-2.1',
      category: 'image',
      promptLimit: { value: 131072, unit: 'tokens' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '2:3', '3:2', '1:4', '4:1', '1:8', '8:1', '4:5', '5:4', '21:9', '9:21'],
        qualities: ['1K', '2K', '4K'],
      },
    },
    {
      id: 'vertex-nano-banana-3',
      name: 'Nano Banana 3',
      generatorId: 'VertexAI',
      modelId: NANO_BANANA_3_MODEL_ID,
      category: 'image',
      promptLimit: { value: 131072, unit: 'tokens' },
      options: NANO_BANANA_3_GOOGLE_OPTIONS,
    },
    {
      id: 'vertex-nano-banana-pro',
      name: 'nano banana Pro',
      generatorId: 'VertexAI',
      modelId: 'gemini-3-pro-image',
      category: 'image',
      promptLimit: { value: 65536, unit: 'tokens' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '2:3', '3:2', '1:4', '4:1', '4:5', '5:4', '21:9'],
        qualities: ['1K', '2K', '4K'],
      },
    },
    {
      id: 'vertex-nano-banana-2-lite',
      name: 'nano banana 2 Lite',
      generatorId: 'VertexAI',
      modelId: 'gemini-3.1-flash-lite-image',
      category: 'image',
      promptLimit: { value: 131072, unit: 'tokens' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '2:3', '3:2', '4:5', '5:4', '21:9'],
        qualities: ['1K'],
      },
    },
    {
      id: 'vertex-gemini-4-carbon-text',
      name: 'Gemini 4 Carbon',
      generatorId: 'VertexAI',
      modelId: 'gemini-4-carbon',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: {
        // Gemini 4 runs on Google's tuned sampling; temperature is not sent.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'vertex-gemini-4-argon-text',
      name: 'Gemini 4 Argon',
      generatorId: 'VertexAI',
      modelId: 'gemini-4-argon',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: {
        // Gemini 4 runs on Google's tuned sampling; temperature is not sent.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'vertex-gemini-4-hydrogen-text',
      name: 'Gemini 4 Hydrogen',
      generatorId: 'VertexAI',
      modelId: 'gemini-4-hydrogen',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: {
        // Gemini 4 runs on Google's tuned sampling; temperature is not sent.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'vertex-gemini-3.8-flash-text',
      name: 'Gemini 3.8 Flash',
      generatorId: 'VertexAI',
      modelId: 'gemini-3.8-flash',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'vertex-gemini-3.7-flash-text',
      name: 'Gemini 3.7 Flash',
      generatorId: 'VertexAI',
      modelId: 'gemini-3.7-flash',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'vertex-gemini-3.6-flash-text',
      name: 'Gemini 3.6 Flash',
      generatorId: 'VertexAI',
      modelId: 'gemini-3.6-flash',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'vertex-gemini-3.5-flash-text',
      name: 'Gemini 3.5 Flash',
      generatorId: 'VertexAI',
      modelId: 'gemini-3.5-flash',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'vertex-gemini-3.5-flash-lite-text',
      name: 'Gemini 3.5 Flash Lite',
      generatorId: 'VertexAI',
      modelId: 'gemini-3.5-flash-lite',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'vertex-lyria-3-clip-audio',
      name: 'Lyria 3 Clip',
      generatorId: 'VertexAI',
      modelId: 'lyria-3-clip-preview',
      category: 'audio',
      options: {
        audioFormats: ['mp3'],
        audioGenerationKind: 'music',
        supportsReferenceImages: true,
      },
    },
    {
      id: 'vertex-lyria-3-pro-audio',
      name: 'Lyria 3 Pro',
      generatorId: 'VertexAI',
      modelId: 'lyria-3-pro-preview',
      category: 'audio',
      options: {
        audioFormats: ['mp3', 'wav'],
        audioGenerationKind: 'music',
        supportsReferenceImages: true,
      },
    },
    {
      id: 'vertex-gemini-3.8-flash-tts-audio',
      name: 'Gemini 3.8 Flash TTS',
      generatorId: 'VertexAI',
      modelId: 'gemini-3.8-flash-tts',
      category: 'audio',
      promptLimit: { value: 32000, unit: 'tokens' },
      options: {
        audioFormats: ['wav', 'mp3', 'aac'],
        audioGenerationKind: 'tts',
        voices: [...GEMINI_TTS_VOICES],
        supportsMultiSpeaker: true,
      },
    },
    {
      id: 'vertex-gemini-3.1-flash-tts-audio',
      name: 'Gemini 3.8 Flash-Lite TTS',
      generatorId: 'VertexAI',
      modelId: 'gemini-3.8-flash-lite-tts',
      category: 'audio',
      promptLimit: { value: 32000, unit: 'tokens' },
      options: {
        audioFormats: ['wav', 'mp3', 'aac'],
        audioGenerationKind: 'tts',
        voices: [...GEMINI_TTS_VOICES],
        supportsMultiSpeaker: true,
      },
    },
  ],
  RunningHub: [
    {
      id: 'runninghub-seedance-2-5-token-video',
      name: 'Seedance 2.5 Token',
      generatorId: 'RunningHub',
      modelId: 'bytedance/seedance-2.5-token/text-to-video',
      category: 'video',
      promptLimit: { value: 20480, unit: 'characters' },
      options: { aspectRatios: ['adaptive', '16:9', '4:3', '1:1', '3:4', '9:16', '21:9'], resolutions: ['720p', '480p'], durations: [4, 5, 6, 8, 10, 12, 15, 20, 25, 30, -1], sounds: ['on', 'off'], supportsReferenceImages: false },
    },
    {
      id: 'runninghub-seedream-5-5-layer-decomposition',
      name: 'Seedream 5.5 Layer Decomposition',
      generatorId: 'RunningHub',
      modelId: 'seedream-v5.5/layer-decomposition',
      category: 'image',
      options: { qualities: ['auto', '1K', '1.5K', '2K', '3K'], supportsReferenceImages: true },
    },
    {
      id: 'runninghub-nano-banana-2',
      name: 'nano banana 2',
      generatorId: 'RunningHub',
      modelId: 'rhart-image-n-g31-flash',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '2:3', '3:2', '1:4', '4:1', '1:8', '8:1', '4:5', '5:4', '21:9', '9:21', 'auto'],
        qualities: ['1K', '2K', '4K'],
      },
    },
    {
      id: 'runninghub-nano-banana-pro',
      name: 'nano banana Pro',
      generatorId: 'RunningHub',
      modelId: 'rhart-image-n-pro',
      category: 'image',
      promptLimit: { value: 20000, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '5:4', '4:5', '21:9', 'auto'],
        qualities: ['1K', '2K', '4K'],
      },
    },
    {
      id: 'runninghub-gpt-image-2-5-sunburst',
      name: 'GPT Image 2.5 Sunburst',
      generatorId: 'RunningHub',
      // RunningHub serves the 2.5 tiers under a two-segment path rather than a
      // flat model slug, so the endpoint suffix is appended to `<model>/<tier>`.
      modelId: 'rhart-image-g-2.5/sunburst',
      category: 'image',
      promptLimit: { value: 20000, unit: 'characters' },
      options: {
        // The ratios RunningHub's own error names as the ones its size
        // parameter accepts, `auto` included. The docs list five more — 1:2,
        // 2:1, 1:3, 3:1 and 9:21 — that the endpoint rejects, so they are not
        // offered on any of the four 2.5 entries.
        aspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '5:4', '4:5', '21:9', 'auto'],
        qualities: ['1K', '2K', '4K'],
      },
    },
    {
      id: 'runninghub-gpt-image-2-5-flare',
      name: 'GPT Image 2.5 Flare',
      generatorId: 'RunningHub',
      modelId: 'rhart-image-g-2.5/flare',
      category: 'image',
      promptLimit: { value: 20000, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '5:4', '4:5', '21:9', 'auto'],
        qualities: ['1K', '2K', '4K'],
      },
    },
    {
      id: 'runninghub-gpt-image-2-5-official-token-sunburst',
      name: 'GPT Image 2.5 Sunburst Official',
      generatorId: 'RunningHub',
      modelId: 'rhart-image-g-2.5-official-token/sunburst',
      category: 'image',
      promptLimit: { value: 32000, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '5:4', '4:5', '21:9', 'auto'],
        // The official-token endpoints require a resolution tier and take an
        // optional quality tier; both are carried in this one picker value and
        // split apart in running-hub-generator.ts. `XHigh` is spelled without a
        // separator so the splitter reads it as one tier rather than `high`.
        qualities: [
          '1K Auto', '1K Low', '1K Medium', '1K High', '1K XHigh', '1K Max',
          '2K Auto', '2K Low', '2K Medium', '2K High', '2K XHigh', '2K Max',
          '4K Auto', '4K Low', '4K Medium', '4K High', '4K XHigh', '4K Max',
        ],
        backgrounds: ['auto', 'transparent', 'opaque'],
      },
    },
    {
      id: 'runninghub-gpt-image-2-5-official-token-flare',
      name: 'GPT Image 2.5 Flare Official',
      generatorId: 'RunningHub',
      modelId: 'rhart-image-g-2.5-official-token/flare',
      category: 'image',
      promptLimit: { value: 32000, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '5:4', '4:5', '21:9', 'auto'],
        qualities: [
          '1K Auto', '1K Low', '1K Medium', '1K High', '1K XHigh', '1K Max',
          '2K Auto', '2K Low', '2K Medium', '2K High', '2K XHigh', '2K Max',
          '4K Auto', '4K Low', '4K Medium', '4K High', '4K XHigh', '4K Max',
        ],
        backgrounds: ['auto', 'transparent', 'opaque'],
      },
    },
    {
      id: 'runninghub-gpt-image-2',
      name: 'GPT Image 2',
      generatorId: 'RunningHub',
      modelId: 'rhart-image-g-2',
      category: 'image',
      promptLimit: { value: 20000, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '3:2', '2:3', '4:3', '3:4', '5:4', '4:5', '16:9', '9:16', '21:9', '9:21'],
        qualities: ['1K', '2K', '4K'],
      },
    },
    {
      id: 'runninghub-gpt-image-2-official',
      name: 'GPT Image 2 Official',
      generatorId: 'RunningHub',
      modelId: 'rhart-image-g-2-official',
      category: 'image',
      promptLimit: { value: 20000, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '1:2', '2:1', '1:3', '3:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '9:21'],
        // The official endpoint takes a resolution tier and a quality tier as
        // two separate required fields; both are carried in this one picker
        // value and split apart in running-hub-generator.ts.
        qualities: [
          '1K Low', '1K Medium', '1K High',
          '2K Low', '2K Medium', '2K High',
          '4K Low', '4K Medium', '4K High',
        ],
      },
    },
    {
      // `id` stays on the Qwen Image 2 Pro name so projects pinned to that
      // retired model resolve to its successor rather than to no model at all.
      id: 'runninghub-qwen-image-2-pro',
      name: 'Qwen Image 3 Pro',
      generatorId: 'RunningHub',
      modelId: 'alibaba/qwen-image-3.0-pro',
      category: 'image',
      promptLimit: { value: 4500, unit: 'tokens' },
      options: {
        // The size enum has no 21:9 entry.
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '2:3', '3:2'],
        qualities: ['1K', '2K'],
      },
    },
    {
      id: 'runninghub-qwen-image-3',
      name: 'Qwen Image 3',
      generatorId: 'RunningHub',
      modelId: 'alibaba/qwen-image-3.0',
      category: 'image',
      promptLimit: { value: 4500, unit: 'tokens' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '2:3', '3:2'],
        qualities: ['1K', '2K'],
      },
    },
    {
      // `id` stays on the old name so saved projects keep their selection.
      // The display name follows the model RunningHub actually serves here,
      // `rhart-imagine-image-quality`, which is the quality tier rather than
      // the retired Pro one.
      id: 'runninghub-grok-imagine-pro',
      name: 'Grok Imagine Quality',
      generatorId: 'RunningHub',
      modelId: 'rhart-imagine-image-quality',
      category: 'image',
      // The API rejects a longer prompt outright (error 1007), rather than
      // truncating it itself.
      promptLimit: { value: 4000, unit: 'characters' },
      options: {
        // `auto` keeps the source framing and is accepted by `/edit` only —
        // the text-to-image endpoint has no such value, so the generator omits
        // the field there instead of sending it.
        aspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', 'auto'],
        qualities: ['1K', '2K'],
      },
    },
    {
      // Named the way RunningHub lists it, which also keeps it apart from
      // `seedream-v5-pro` below — a separate RunningHub listing.
      id: 'runninghub-seedream-5-0-pro',
      name: 'Dola Seedream 5.0 Pro',
      generatorId: 'RunningHub',
      modelId: 'dola-Seedream-5.0-pro',
      category: 'image',
      promptLimit: { value: 5000, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9'],
        qualities: ['1K', '2K'],
      },
    },
    {
      // Splits one source image into a base image plus up to 16 transparent
      // PNG layers, each saved as its own album item. The endpoint is part of
      // the model ID, and the request has no size: the output follows the
      // source, at the resolution tier picked here.
      id: 'runninghub-seedream-5-0-pro-layer-decomposition',
      name: 'Dola Seedream 5.0 Pro Layer Decomposition',
      generatorId: 'RunningHub',
      modelId: 'dola-Seedream-5.0-pro/layer-decomposition',
      category: 'image',
      promptLimit: { value: 2000, unit: 'characters' },
      options: {
        aspectRatios: ['auto'],
        qualities: ['Auto', '1K', '1.5K', '2K'],
      },
    },
    {
      id: 'runninghub-seedream-v5-pro',
      name: 'Seedream V5 Pro',
      generatorId: 'RunningHub',
      modelId: 'seedream-v5-pro',
      category: 'image',
      promptLimit: { value: 2000, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9'],
        qualities: ['1K', '2K'],
      },
    },
    {
      id: 'runninghub-wan-2-7-pro',
      name: 'Wan 2.7 Pro',
      generatorId: 'RunningHub',
      modelId: 'alibaba/wan-2.7',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9'],
        qualities: ['1K', '2K'],
      },
    },
    {
      id: 'runninghub-seedance-2-0-global-video',
      name: 'Seedance 2.0 Global',
      generatorId: 'RunningHub',
      modelId: 'bytedance/seedance-2.0-global',
      category: 'video',
      promptLimit: { value: 20480, unit: 'characters' },
      options: {
        aspectRatios: ['adaptive', '16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
        resolutions: ['480p', '720p', 'native1080p', '1080p', '2k', '4k'],
        durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        sounds: ['on', 'off'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'runninghub-seedance-2-0-global-multimodal-reference-video',
      name: 'Seedance 2.0 Global Multimodal Reference',
      generatorId: 'RunningHub',
      modelId: 'bytedance/seedance-2.0-global/multimodal-video',
      category: 'video',
      promptLimit: { value: 20480, unit: 'characters' },
      options: {
        aspectRatios: ['adaptive', '16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
        resolutions: ['480p', '720p', 'native1080p', '1080p', '2k', '4k'],
        durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        sounds: ['on', 'off'],
        supportsReferenceImages: true,
        supportsReferenceVideo: true,
        supportsReferenceAudio: true,
      },
    },
    {
      id: 'runninghub-minimax-hailuo-h3-video',
      name: 'MiniMax Hailuo H3',
      generatorId: 'RunningHub',
      modelId: 'minimax/hailuo-h3/image-to-video',
      category: 'video',
      promptLimit: { value: 20480, unit: 'characters' },
      options: {
        // Hailuo H3 takes no ratio parameter — the output follows the first frame.
        aspectRatios: ['adaptive'],
        resolutions: ['2K', '768P'],
        durations: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'runninghub-minimax-hailuo-h3-multimodal-reference-video',
      name: 'MiniMax Hailuo H3 Multimodal Reference',
      generatorId: 'RunningHub',
      modelId: 'minimax/hailuo-h3/multimodal-to-video',
      category: 'video',
      promptLimit: { value: 20480, unit: 'characters' },
      options: {
        aspectRatios: ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
        resolutions: ['2K', '768P'],
        durations: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        supportsReferenceImages: true,
        supportsReferenceVideo: true,
        supportsReferenceAudio: true,
      },
    },
  ],
  KlingAI: [
    {
      id: 'kling-omni-image-o1',
      name: 'Kling Image O1',
      generatorId: 'KlingAI',
      modelId: 'kling-image-o1',
      category: 'image',
      promptLimit: { value: 2500, unit: 'characters' },
      options: {
        aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9', 'auto'],
        qualities: ['1K', '2K'],
      },
    },
    {
      id: 'kling-v3-omni-image',
      name: 'Kling V3 Omni',
      generatorId: 'KlingAI',
      modelId: 'kling-v3-omni',
      category: 'image',
      promptLimit: { value: 2500, unit: 'characters' },
      options: {
        aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9', 'auto'],
        qualities: ['1K', '2K', '4K'],
      },
    },
    {
      id: 'kling-v3-image',
      name: 'Kling V3 Standard',
      generatorId: 'KlingAI',
      modelId: 'kling-v3',
      category: 'image',
      promptLimit: { value: 2500, unit: 'characters' },
      options: {
        aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9'],
        qualities: ['1K', '2K'],
      },
    },
    {
      id: 'kling-v2-1-image',
      name: 'Kling V2.1 Standard',
      generatorId: 'KlingAI',
      modelId: 'kling-v2-1',
      category: 'image',
      promptLimit: { value: 2500, unit: 'characters' },
      options: {
        aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9'],
        qualities: ['1K', '2K'],
      },
    },
    {
      id: 'kling-v2-image',
      name: 'Kling V2 Standard',
      generatorId: 'KlingAI',
      modelId: 'kling-v2',
      category: 'image',
      promptLimit: { value: 2500, unit: 'characters' },
      options: {
        aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9'],
        qualities: ['1K', '2K'],
      },
    },
    {
      id: 'kling-v1-5-image',
      name: 'Kling V1.5 Standard',
      generatorId: 'KlingAI',
      modelId: 'kling-v1-5',
      category: 'image',
      promptLimit: { value: 2500, unit: 'characters' },
      options: {
        aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9'],
        qualities: ['1K', '2K'],
      },
    },
    {
      id: 'kling-v1-image',
      name: 'Kling V1 Standard',
      generatorId: 'KlingAI',
      modelId: 'kling-v1',
      category: 'image',
      promptLimit: { value: 2500, unit: 'characters' },
      options: {
        aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9'],
        qualities: ['1K'],
      },
    },
    {
      id: 'kling-video-o1-video',
      name: 'Kling Video O1',
      generatorId: 'KlingAI',
      modelId: 'kling-video-o1',
      category: 'video',
      options: {
        aspectRatios: ['16:9', '9:16', '1:1'],
        resolutions: ['720p'],
        durations: [3, 4, 5, 6, 7, 8, 9, 10],
        sounds: ['on', 'off'],
      },
    },
    {
      id: 'kling-v3-omni-video',
      name: 'Kling V3 Omni Video',
      generatorId: 'KlingAI',
      modelId: 'kling-v3-omni',
      category: 'video',
      options: {
        aspectRatios: ['16:9', '9:16', '1:1'],
        resolutions: ['720p'],
        durations: [3, 4, 5, 6, 7, 8, 9, 10],
        sounds: ['on', 'off'],
      },
    },
  ],
  OpenAI: [
    {
      id: 'openai-gpt-image-2-6-sunburst',
      name: 'GPT Image 2.6 Sunburst',
      generatorId: 'OpenAI',
      modelId: 'gpt-image-2.6-sunburst',
      category: 'image',
      options: {
        aspectRatios: ['1024x1024', '1536x1024', '1024x1536', '2048x2048', '2048x1152', '1152x2048', '3840x2160', '2160x3840', 'auto'],
        qualities: ['low', 'medium', 'high', 'xhigh', 'max', 'auto'],
        backgrounds: ['transparent', 'opaque', 'auto'],
      },
    },
    {
      id: 'openai-gpt-image-2-6-flare',
      name: 'GPT Image 2.6 Flare',
      generatorId: 'OpenAI',
      modelId: 'gpt-image-2.6-flare',
      category: 'image',
      options: {
        aspectRatios: ['1024x1024', '1536x1024', '1024x1536', '2048x2048', '2048x1152', '1152x2048', '3840x2160', '2160x3840', 'auto'],
        qualities: ['low', 'medium', 'high', 'xhigh', 'max', 'auto'],
        backgrounds: ['transparent', 'opaque', 'auto'],
      },
    },
    {
      id: 'openai-gpt-6.2-astra-text',
      name: 'GPT-6.2 Astra',
      generatorId: 'OpenAI',
      modelId: 'gpt-6.2-astra',
      category: 'text',
      promptLimit: { value: 1050000, unit: 'tokens' },
      options: { maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 128000], supportsReferenceImages: true },
    },
    {
      id: 'openai-gpt-6.2-sol-text',
      name: 'GPT-6.2 Sol',
      generatorId: 'OpenAI',
      modelId: 'gpt-6.2-sol',
      category: 'text',
      promptLimit: { value: 1050000, unit: 'tokens' },
      options: { maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 128000], supportsReferenceImages: true },
    },
    {
      id: 'openai-gpt-image-2-5-sunburst',
      name: 'GPT Image 2.5 Sunburst',
      generatorId: 'OpenAI',
      modelId: 'gpt-image-2.5-sunburst',
      category: 'image',
      options: {
        aspectRatios: ['1024x1024', '1536x1024', '1024x1536', '2048x2048', '2048x1152', '1152x2048', '3840x2160', '2160x3840', 'auto'],
        qualities: ['low', 'medium', 'high', 'xhigh', 'max', 'auto'],
        backgrounds: ['transparent', 'opaque', 'auto'],
      },
    },
    {
      id: 'openai-gpt-image-2-5-flare',
      name: 'GPT Image 2.5 Flare',
      generatorId: 'OpenAI',
      modelId: 'gpt-image-2.5-flare',
      category: 'image',
      options: {
        aspectRatios: ['1024x1024', '1536x1024', '1024x1536', '2048x2048', '2048x1152', '1152x2048', '3840x2160', '2160x3840', 'auto'],
        qualities: ['low', 'medium', 'high', 'xhigh', 'max', 'auto'],
        backgrounds: ['transparent', 'opaque', 'auto'],
      },
    },
    {
      id: 'openai-gpt-image-2',
      name: 'GPT Image 2',
      generatorId: 'OpenAI',
      modelId: 'gpt-image-2',
      category: 'image',
      options: {
        aspectRatios: ['1024x1024', '1536x1024', '1024x1536', '2048x2048', '2048x1152', '1152x2048', '3840x2160', '2160x3840', 'auto'],
        qualities: ['low', 'medium', 'high', 'auto'],
        backgrounds: ['auto', 'opaque'],
      },
    },
    {
      id: 'openai-gpt-image-1-mini',
      name: 'GPT Image 1 Mini',
      generatorId: 'OpenAI',
      modelId: 'gpt-image-1-mini',
      category: 'image',
      options: {
        aspectRatios: ['1024x1024', '1024x1536', '1536x1024', 'auto'],
        qualities: ['low', 'medium', 'high', 'auto'],
        backgrounds: ['transparent', 'opaque', 'auto'],
      },
    },
    {
      id: 'openai-gpt-6-astra-text',
      name: 'GPT-6 Astra',
      generatorId: 'OpenAI',
      modelId: 'gpt-6-astra',
      category: 'text',
      promptLimit: { value: 922000, unit: 'tokens' },
      options: {
        // GPT-6 reasoning models only accept the default sampling; temperature is not sent.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 128000],
      },
    },
    {
      id: 'openai-gpt-6.1-sol-text',
      name: 'GPT-6.1 Sol',
      generatorId: 'OpenAI',
      modelId: 'gpt-6.1-sol',
      category: 'text',
      promptLimit: { value: 922000, unit: 'tokens' },
      options: {
        // GPT-6 reasoning models only accept the default sampling; temperature is not sent.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 128000],
      },
    },
    {
      id: 'openai-gpt-6.1-terra-text',
      name: 'GPT-6.1 Terra',
      generatorId: 'OpenAI',
      modelId: 'gpt-6.1-terra',
      category: 'text',
      promptLimit: { value: 922000, unit: 'tokens' },
      options: {
        // GPT-6 reasoning models only accept the default sampling; temperature is not sent.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 128000],
      },
    },
    {
      id: 'openai-gpt-6-sol-text',
      name: 'GPT-6 Sol',
      generatorId: 'OpenAI',
      modelId: 'gpt-6-sol',
      category: 'text',
      promptLimit: { value: 922000, unit: 'tokens' },
      options: {
        // GPT-6 reasoning models only accept the default sampling; temperature is not sent.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 128000],
      },
    },
    {
      id: 'openai-gpt-6-luna-text',
      name: 'GPT-6 Luna',
      generatorId: 'OpenAI',
      modelId: 'gpt-6-luna',
      category: 'text',
      promptLimit: { value: 922000, unit: 'tokens' },
      options: {
        // GPT-6 reasoning models only accept the default sampling; temperature is not sent.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 128000],
      },
    },
  ],
  Grok: [
    {
      id: 'grok-4.7-text',
      name: 'Grok 4.7',
      generatorId: 'Grok',
      modelId: 'grok-4.7',
      category: 'text',
      promptLimit: { value: 500000, unit: 'tokens' },
      options: { maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768], supportsReferenceImages: true },
    },
    {
      id: 'grok-imagine-image-2.0',
      name: 'Grok Imagine Image 2.0',
      generatorId: 'Grok',
      modelId: 'grok-imagine-image-2.0',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '3:4', '4:3', '9:16', '16:9', '2:3', '3:2', '9:19.5', '19.5:9', '9:20', '20:9', '1:2', '2:1', 'auto'],
        // Same quality + resolution pair as the 1.x tiers, which `parseQualityPreset`
        // splits back out of the project's single quality picker.
        qualities: ['low/1k', 'low/2k', 'medium/1k', 'medium/2k', 'high/1k', 'high/2k'],
      },
    },
    {
      id: 'grok-imagine-image',
      name: 'Grok Imagine',
      generatorId: 'Grok',
      modelId: 'grok-imagine-image',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '3:4', '4:3', '9:16', '16:9', '2:3', '3:2', '9:19.5', '19.5:9', '9:20', '20:9', '1:2', '2:1', 'auto'],
        qualities: ['low/1k', 'low/2k', 'medium/1k', 'medium/2k', 'high/1k', 'high/2k'],
      },
    },
    {
      // Keep saved selections on xAI's legacy slug, which routes to 2.0 Low.
      id: 'grok-imagine-image-pro',
      name: 'Grok Imagine Image 2.0 (Low legacy channel)',
      generatorId: 'Grok',
      modelId: 'grok-imagine-image-quality',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '3:4', '4:3', '9:16', '16:9', '2:3', '3:2', '9:19.5', '19.5:9', '9:20', '20:9', '1:2', '2:1', 'auto'],
        qualities: ['low/1k', 'low/2k'],
      },
    },
    {
      id: 'grok-4.6-text',
      name: 'Grok 4.6',
      generatorId: 'Grok',
      modelId: 'grok-4.6',
      category: 'text',
      promptLimit: { value: 500000, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768],
      },
    },
    {
      id: 'grok-4.5-text',
      name: 'Grok 4.5',
      generatorId: 'Grok',
      modelId: 'grok-4.5',
      category: 'text',
      promptLimit: { value: 500000, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768],
      },
    },
    {
      id: 'grok-4.20-text',
      name: 'Grok 4.20',
      generatorId: 'Grok',
      modelId: 'grok-4.20-0309-non-reasoning',
      category: 'text',
      promptLimit: { value: 2000000, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768],
      },
    },
    {
      id: 'grok-4.3-text',
      name: 'Grok 4.3',
      generatorId: 'Grok',
      modelId: 'grok-4.3',
      category: 'text',
      promptLimit: { value: 2000000, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768],
      },
    },
    {
      id: 'grok-4.1-fast-text',
      name: 'Grok 4.1 Fast',
      generatorId: 'Grok',
      modelId: 'grok-4-1-fast-non-reasoning',
      category: 'text',
      promptLimit: { value: 2000000, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768],
      },
    },
    {
      // `id` stays on the unversioned name so saved projects keep their selection.
      // Imagine Video 1.5 supersedes `grok-imagine-video` and takes the same
      // aspect_ratio / resolution / duration payload, so only the model ID moves.
      id: 'grok-imagine-video',
      name: 'Grok Imagine Video 1.5',
      generatorId: 'Grok',
      modelId: 'grok-imagine-video-1.5',
      category: 'video',
      options: {
        aspectRatios: ['16:9', '9:16'],
        resolutions: ['720p', '1080p'],
        durations: [4, 6, 8, 10, 15],
      },
    },
  ],
  Claude: [
    {
      id: 'claude-fable-5-2-text',
      name: 'Claude Fable 5.2',
      generatorId: 'Claude',
      modelId: 'claude-fable-5-2',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: {
        // Fable 5.2 uses always-on adaptive thinking and rejects disabled/manual thinking controls.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072],
      },
    },
    {
      id: 'claude-opus-5-5-text',
      name: 'Claude Opus 5.5',
      generatorId: 'Claude',
      modelId: 'claude-opus-5-5',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: {
        // Opus 5.5 always thinks and rejects non-default sampling parameters; only the default temperature is allowed.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072],
      },
    },
    {
      id: 'claude-sonnet-5-5-text',
      name: 'Claude Sonnet 5.5',
      generatorId: 'Claude',
      modelId: 'claude-sonnet-5-5',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: {
        // Sonnet 5.5 rejects non-default sampling parameters; only the default temperature is allowed.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072],
      },
    },
    {
      id: 'claude-haiku-5-5-text',
      name: 'Claude Haiku 5.5',
      generatorId: 'Claude',
      modelId: 'claude-haiku-5-5',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: {
        // Haiku 5.5 rejects non-default sampling parameters; only the default temperature is allowed.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072],
      },
    },
    {
      id: 'claude-fable-5-1-text',
      name: 'Claude Fable 5.1',
      generatorId: 'Claude',
      modelId: 'claude-fable-5-1',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: {
        // Fable 5.1 uses always-on adaptive thinking and rejects disabled/manual thinking controls.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072],
      },
    },
    {
      id: 'claude-fable-5-text',
      name: 'Claude Fable 5',
      generatorId: 'Claude',
      modelId: 'claude-fable-5',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: {
        // Fable 5 uses always-on adaptive thinking and rejects disabled/manual thinking controls.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072],
      },
    },
    {
      id: 'claude-opus-5-text',
      name: 'Claude Opus 5',
      generatorId: 'Claude',
      modelId: 'claude-opus-5',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: {
        // Opus 5 rejects non-default sampling parameters; only the default temperature is allowed.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072],
      },
    },
    {
      id: 'claude-sonnet-5-text',
      name: 'Claude Sonnet 5',
      generatorId: 'Claude',
      modelId: 'claude-sonnet-5',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: {
        // Sonnet 5 rejects non-default sampling parameters; only the default temperature is allowed.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072],
      },
    },
  ],
  BytePlus: [
    {
      id: 'byteplus-seedream-5-5',
      name: 'Seedream 5.5',
      generatorId: 'BytePlus',
      modelId: 'dola-seedream-5-5-261028',
      category: 'image',
      options: { aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9', 'auto'], qualities: ['2K', '1K', '1.5K'], supportsReferenceImages: true },
    },
    {
      id: 'byteplus-seedance-2-5-flash-video',
      name: 'Seedance 2.5 Flash',
      generatorId: 'BytePlus',
      modelId: 'dreamina-seedance-2-5-flash-261115',
      category: 'video',
      promptLimit: { value: 20480, unit: 'characters' },
      options: { aspectRatios: ['adaptive', '16:9', '4:3', '1:1', '3:4', '9:16', '21:9'], resolutions: ['720p', '480p'], durations: [4, 5, 6, 8, 10, 12, 15, 20, 25, 30, -1], sounds: ['on', 'off'], supportsReferenceImages: true, supportsReferenceVideo: true, supportsReferenceAudio: true },
    },
    {
      id: 'byteplus-seedream-5-0-pro',
      name: 'Seedream 5.0 Pro',
      generatorId: 'BytePlus',
      modelId: 'dola-seedream-5-0-pro-260628',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9'],
        qualities: ['1K', '1.5K', '2K'],
      },
    },
    {
      id: 'byteplus-seedream-5-0-lite',
      name: 'Seedream 5.0 Lite',
      generatorId: 'BytePlus',
      modelId: 'seedream-5-0-260128',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9'],
        qualities: ['2K', '3K', '4K'],
      },
    },
    {
      id: 'byteplus-seedream-4-5',
      name: 'Seedream 4.5',
      generatorId: 'BytePlus',
      modelId: 'seedream-4-5-251128',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9'],
        qualities: ['2K', '4K'],
      },
    },
    {
      id: 'byteplus-seedream-4-0',
      name: 'Seedream 4.0',
      generatorId: 'BytePlus',
      modelId: 'seedream-4-0-250828',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9'],
        qualities: ['1K', '2K', '4K'],
      },
    },
    {
      id: 'byteplus-seedream-3-0-t2i',
      name: 'Seedream 3.0 T2I',
      generatorId: 'BytePlus',
      modelId: 'seedream-3-0-t2i-250415',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9'],
      },
    },
    {
      id: 'byteplus-seededit-3-0-i2i',
      name: 'Seededit 3.0 I2I',
      generatorId: 'BytePlus',
      modelId: 'seededit-3-0-i2i-250628',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3'],
      },
    },
    {
      id: 'byteplus-seedance-2-5-video',
      name: 'Seedance 2.5',
      generatorId: 'BytePlus',
      modelId: 'dreamina-seedance-2-5-260628',
      category: 'video',
      promptLimit: { value: 20480, unit: 'characters' },
      options: {
        aspectRatios: ['adaptive', '16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
        resolutions: ['480p', '720p'],
        durations: [4, 5, 6, 8, 10, 12, 15, 20, 25, 30, -1],
        sounds: ['on', 'off'],
        supportsReferenceImages: true,
        supportsReferenceVideo: true,
        supportsReferenceAudio: true,
      },
    },
    {
      id: 'byteplus-seedance-1-5-pro-video',
      name: 'Seedance 2.0 Mini',
      generatorId: 'BytePlus',
      modelId: 'dreamina-seedance-2-0-mini-260615',
      category: 'video',
      options: {
        aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
        resolutions: ['480p', '720p', '1080p'],
        durations: [4, 5, 6, 8, 10, 12],
        sounds: ['on', 'off'],
        supportsReferenceImages: true,
        supportsReferenceVideo: true,
      },
    },
    {
      id: 'byteplus-seedance-1-0-pro-video',
      name: 'Seedance 1.0 Pro',
      generatorId: 'BytePlus',
      modelId: 'seedance-1-0-pro-250528',
      category: 'video',
      options: {
        aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
        resolutions: ['480p', '720p', '1080p'],
        durations: [2, 4, 5, 6, 8, 10, 12],
      },
    },
    {
      id: 'byteplus-seedance-1-0-pro-fast-video',
      name: 'Seedance 1.0 Pro Fast',
      generatorId: 'BytePlus',
      modelId: 'seedance-1-0-pro-fast-251015',
      category: 'video',
      options: {
        aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
        resolutions: ['480p', '720p', '1080p'],
        durations: [2, 4, 5, 6, 8, 10, 12],
      },
    },
  ],
  Replicate: [
    {
      id: 'replicate-flux-3-video',
      name: 'FLUX 3 Video (Early Access)',
      generatorId: 'Replicate',
      modelId: 'black-forest-labs/flux-3',
      category: 'video',
      options: {
        aspectRatios: ['auto', '16:9', '9:16', '1:1', '4:3', '3:4', '2:1', '21:9'],
        resolutions: ['720p', '1080p'],
        durations: [5, 6, 8, 10, 12, 15, 20],
        sounds: ['on', 'off'],
        supportsReferenceImages: true,
        supportsReferenceVideo: true,
      },
    },
    {
      id: 'replicate-flux-3-image',
      name: 'FLUX 3 Image',
      generatorId: 'Replicate',
      modelId: 'black-forest-labs/flux-3-image',
      category: 'image',
      options: { aspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9'], qualities: ['1k', '1.5k', '2k', '4k'], supportsReferenceImages: true },
    },
    {
      id: 'replicate-seedance-2-5-video',
      name: 'Seedance 2.5',
      generatorId: 'Replicate',
      modelId: 'bytedance/seedance-2.5',
      category: 'video',
      options: { aspectRatios: ['adaptive', '16:9', '4:3', '1:1', '3:4', '9:16', '21:9'], resolutions: ['720p', '480p'], durations: [4, 5, 6, 8, 10, 12, 15, 20, 25, 30, -1], sounds: ['on', 'off'], supportsReferenceImages: true, supportsReferenceVideo: true, supportsReferenceAudio: true },
    },
    {
      id: 'replicate-seedance-2-0-fast-video',
      name: 'Seedance 2.0 Fast',
      generatorId: 'Replicate',
      modelId: 'bytedance/seedance-2.0-fast',
      category: 'video',
      options: {
        aspectRatios: ['adaptive', '16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
        resolutions: ['480p', '720p'],
        durations: [5, 7, 8],
        sounds: ['on', 'off'],
        supportsReferenceVideo: true,
        supportsReferenceAudio: true,
      },
    },
    {
      id: 'replicate-seedance-2-0-video',
      name: 'Seedance 2.0',
      generatorId: 'Replicate',
      modelId: 'bytedance/seedance-2.0',
      category: 'video',
      options: {
        aspectRatios: ['adaptive', '16:9', '4:3', '1:1', '3:4', '9:16', '21:9'],
        resolutions: ['480p', '720p'],
        durations: [5, 7, 8, 10, 15, -1],
        sounds: ['on', 'off'],
        supportsReferenceVideo: true,
        supportsReferenceAudio: true,
      },
    },
    {
      id: 'replicate-flux-2-pro-image',
      name: 'Flux 2 Pro',
      generatorId: 'Replicate',
      modelId: 'black-forest-labs/flux-2-pro',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '3:2', '2:3', '4:3', '3:4', 'match_input_image'],
        qualities: ['0.25 MP', '0.5 MP', '1 MP', '2 MP', '4 MP'],
      },
    },
    {
      id: 'replicate-flux-2-flex-image',
      name: 'Flux 2 Flex',
      generatorId: 'Replicate',
      modelId: 'black-forest-labs/flux-2-flex',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '3:2', '2:3', '4:3', '3:4', 'match_input_image'],
        qualities: ['0.25 MP', '0.5 MP', '1 MP', '2 MP', '4 MP'],
        stepsOptions: [10, 20, 30, 40, 50],
        guidanceOptions: [2.0, 3.0, 3.5, 4.0, 5.0],
      },
    },
    {
      id: 'replicate-flux-2-max-image',
      name: 'Flux 2 Max',
      generatorId: 'Replicate',
      modelId: 'black-forest-labs/flux-2-max',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '3:2', '2:3', '4:3', '3:4', 'match_input_image'],
        qualities: ['0.25 MP', '0.5 MP', '1 MP', '2 MP', '4 MP'],
      },
    },
  ],
  Alibabacloud: [
    {
      id: 'alibabacloud-qwen4-max-text',
      name: 'Qwen4 Max',
      generatorId: 'Alibabacloud',
      modelId: 'qwen4-max',
      category: 'text',
      promptLimit: { value: 983616, unit: 'tokens' },
      options: { maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072], supportsReferenceImages: true },
    },
    {
      id: 'alibabacloud-qwen3.8-flash-text',
      name: 'Qwen3.8 Flash',
      generatorId: 'Alibabacloud',
      modelId: 'qwen3.8-flash',
      category: 'text',
      promptLimit: { value: 983616, unit: 'tokens' },
      options: { temperatures: [0, 0.2, 0.5, 0.7, 1], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072], supportsReferenceImages: true },
    },
    {
      id: 'alibabacloud-qwen3.7-plus-text',
      name: 'Qwen3.7 Plus',
      generatorId: 'Alibabacloud',
      modelId: 'qwen3.7-plus',
      category: 'text',
      promptLimit: { value: 983616, unit: 'tokens' },
      options: { temperatures: [0, 0.2, 0.5, 0.7, 1], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072], supportsReferenceImages: true },
    },
    {
      id: 'alibabacloud-qwen3.8-max-text',
      name: 'Qwen3.8 Max',
      generatorId: 'Alibabacloud',
      modelId: 'qwen3.8-max',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768],
      },
    },
    {
      id: 'alibabacloud-qwen3.6-max-text',
      name: 'Qwen3.6 Max',
      generatorId: 'Alibabacloud',
      modelId: 'qwen3.6-max',
      category: 'text',
      promptLimit: { value: 256000, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768],
      },
    },
    {
      id: 'alibabacloud-qwen3.6-plus-text',
      name: 'Qwen3.6 Plus',
      generatorId: 'Alibabacloud',
      modelId: 'qwen3.6-plus',
      category: 'text',
      promptLimit: { value: 131072, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768],
      },
    },
    {
      id: 'alibabacloud-qwen3.6-flash-text',
      name: 'Qwen3.6 Flash',
      generatorId: 'Alibabacloud',
      modelId: 'qwen3.6-flash',
      category: 'text',
      promptLimit: { value: 131072, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768],
      },
    },
    {
      id: 'alibabacloud-qwen3.6-vl-max-text',
      name: 'Qwen3.6 VL Max',
      generatorId: 'Alibabacloud',
      modelId: 'qwen3.6-vl-max',
      category: 'text',
      promptLimit: { value: 131072, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384],
      },
    },
    {
      id: 'alibabacloud-qwen3.6-vl-plus-text',
      name: 'Qwen3.6 VL Plus',
      generatorId: 'Alibabacloud',
      modelId: 'qwen3.6-vl-plus',
      category: 'text',
      promptLimit: { value: 131072, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384],
      },
    },
  ],
  Kimi: [
    {
      id: 'kimi-k3.1-pro-text',
      name: 'Kimi K3.1 Pro',
      generatorId: 'Kimi',
      modelId: 'kimi-k3.1-pro',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: { maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768], supportsReferenceImages: true },
    },
    {
      id: 'kimi-k3.1-pro-highspeed-text',
      name: 'Kimi K3.1 Pro Highspeed',
      generatorId: 'Kimi',
      modelId: 'kimi-k3.1-pro-highspeed',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: { maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768], supportsReferenceImages: true },
    },
    {
      id: 'kimi-k3-text',
      name: 'Kimi K3',
      generatorId: 'Kimi',
      modelId: 'kimi-k3',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768],
      },
    },
  ],
  MiniMax: [
    {
      id: 'minimax-h3-image',
      name: 'MiniMax H3 Image',
      generatorId: 'MiniMax',
      modelId: 'MiniMax-H3-Image',
      category: 'image',
      promptLimit: { value: 32000, unit: 'characters' },
      options: { aspectRatios: ['auto', '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9', '9:21', '3:1', '1:3'], qualities: ['2K', '1K', '4K'], supportsReferenceImages: true },
    },
    {
      id: 'minimax-h3-highspeed-video',
      name: 'MiniMax Hailuo H3 Highspeed',
      generatorId: 'MiniMax',
      modelId: 'MiniMax-H3-Highspeed',
      category: 'video',
      options: { aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'], resolutions: ['768P', '480P'], durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], supportsReferenceImages: true, supportsReferenceVideo: true, supportsReferenceAudio: true },
    },
    {
      id: 'minimax-h3-lite-video',
      name: 'MiniMax Hailuo H3 Lite',
      generatorId: 'MiniMax',
      modelId: 'MiniMax-H3-Lite',
      category: 'video',
      options: { aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'], resolutions: ['768P', '480P'], durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], supportsReferenceImages: true, supportsReferenceVideo: true, supportsReferenceAudio: true },
    },
    {
      id: 'minimax-speech-2.8-hd',
      name: 'MiniMax Speech 2.8 HD',
      generatorId: 'MiniMax',
      modelId: 'speech-2.8-hd',
      category: 'audio',
      options: { audioGenerationKind: 'tts', audioFormats: ['mp3', 'wav', 'aac'], voices: [...MINIMAX_TTS_VOICES], supportsMultiSpeaker: false },
    },
    {
      id: 'minimax-speech-2.8-turbo',
      name: 'MiniMax Speech 2.8 Turbo',
      generatorId: 'MiniMax',
      modelId: 'speech-2.8-turbo',
      category: 'audio',
      options: { audioGenerationKind: 'tts', audioFormats: ['mp3', 'wav', 'aac'], voices: [...MINIMAX_TTS_VOICES], supportsMultiSpeaker: false },
    },
    {
      id: 'minimax-m3-text',
      name: 'MiniMax M3',
      generatorId: 'MiniMax',
      modelId: 'MiniMax-M3',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072],
      },
    },
    {
      id: 'minimax-m2.7-text',
      name: 'MiniMax M2.7',
      generatorId: 'MiniMax',
      modelId: 'MiniMax-M2.7',
      category: 'text',
      promptLimit: { value: 204800, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'minimax-m2.7-highspeed-text',
      name: 'MiniMax M2.7 Highspeed',
      generatorId: 'MiniMax',
      modelId: 'MiniMax-M2.7-highspeed',
      category: 'text',
      promptLimit: { value: 204800, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'minimax-m2.5-text',
      name: 'MiniMax M2.5',
      generatorId: 'MiniMax',
      modelId: 'MiniMax-M2.5',
      category: 'text',
      promptLimit: { value: 204800, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'minimax-m2.5-highspeed-text',
      name: 'MiniMax M2.5 Highspeed',
      generatorId: 'MiniMax',
      modelId: 'MiniMax-M2.5-highspeed',
      category: 'text',
      promptLimit: { value: 204800, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'minimax-m2.1-text',
      name: 'MiniMax M2.1',
      generatorId: 'MiniMax',
      modelId: 'MiniMax-M2.1',
      category: 'text',
      promptLimit: { value: 204800, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'minimax-m2.1-highspeed-text',
      name: 'MiniMax M2.1 Highspeed',
      generatorId: 'MiniMax',
      modelId: 'MiniMax-M2.1-highspeed',
      category: 'text',
      promptLimit: { value: 204800, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'minimax-m2-text',
      name: 'MiniMax M2',
      generatorId: 'MiniMax',
      modelId: 'MiniMax-M2',
      category: 'text',
      promptLimit: { value: 204800, unit: 'tokens' },
      options: {
        temperatures: [0, 0.2, 0.5, 0.7, 1.0, 1.5, 2.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
      },
    },
    {
      id: 'minimax-image-01',
      name: 'MiniMax Image 01',
      generatorId: 'MiniMax',
      modelId: 'image-01',
      category: 'image',
      promptLimit: { value: 1500, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '16:9', '4:3', '3:2', '2:3', '3:4', '9:16', '21:9'],
        // Tiers are rendered as explicit pixel dimensions by the generator;
        // 2K is the [512, 2048] per-side ceiling the API accepts.
        qualities: ['1K', '2K'],
      },
    },
    {
      id: 'minimax-hailuo-h3-video',
      name: 'MiniMax Hailuo H3',
      generatorId: 'MiniMax',
      modelId: 'MiniMax-H3',
      category: 'video',
      promptLimit: { value: 7000, unit: 'characters' },
      options: {
        // Text-to-video rejects `adaptive`, so a concrete ratio leads. With a
        // first/last frame the output always follows the input image.
        aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9', 'adaptive'],
        resolutions: ['768P', '2K'],
        durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        supportsReferenceImages: true,
        supportsReferenceVideo: true,
        supportsReferenceAudio: true,
      },
    },
    {
      id: 'minimax-music-3.0-audio',
      name: 'MiniMax Music 3.0',
      generatorId: 'MiniMax',
      modelId: 'music-3.0',
      category: 'audio',
      promptLimit: { value: 3500, unit: 'characters' },
      options: {
        audioFormats: ['mp3', 'wav'],
        audioGenerationKind: 'music',
      },
    },
  ],
  BlackForestLabs: [
    {
      id: 'bfl-flux-3.1-image',
      name: 'FLUX 3.1 Image',
      generatorId: 'BlackForestLabs',
      modelId: 'flux-3.1-image',
      modelVariant: 'quality',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9', '9:21', '2:1', '1:2', '5:4', '4:5', '7:5', '5:7', 'auto'],
        qualities: ['1MP', '2MP', '4MP', '8MP', '12MP', '16MP'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'bfl-flux-3.1-image-fast',
      name: 'FLUX 3.1 Image Fast',
      generatorId: 'BlackForestLabs',
      modelId: 'flux-3.1-image',
      modelVariant: 'fast',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9', '9:21', '2:1', '1:2', '5:4', '4:5', '7:5', '5:7', 'auto'],
        qualities: ['1MP', '2MP', '4MP', '8MP', '12MP', '16MP'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'bfl-flux-3-image',
      name: 'FLUX 3 Image',
      generatorId: 'BlackForestLabs',
      modelId: 'flux-3-image',
      category: 'image',
      options: { aspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9'], qualities: ['1k', '1.5k', '2k', '4k'], supportsReferenceImages: true },
    },
    {
      id: 'bfl-flux-3-image-klein',
      name: 'FLUX 3 Image Klein',
      generatorId: 'BlackForestLabs',
      modelId: 'flux-3-image-klein',
      category: 'image',
      options: { aspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9'], qualities: ['1k', '1.5k', '2k', '4k'], supportsReferenceImages: true },
    },
    {
      id: 'bfl-flux-2-max',
      name: 'Flux 2 Max',
      generatorId: 'BlackForestLabs',
      modelId: 'flux-2-max',
      category: 'image',
      promptLimit: { value: 32768, unit: 'tokens' },
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '3:2', '2:3', '4:3', '3:4', '21:9', '9:21', 'match_input_image'],
        qualities: ['0.25 MP', '0.5 MP', '1 MP', '2 MP', '4 MP'],
      },
    },
    {
      id: 'bfl-flux-2-pro-preview',
      name: 'Flux 2 Pro (Preview)',
      generatorId: 'BlackForestLabs',
      modelId: 'flux-2-pro-preview',
      category: 'image',
      promptLimit: { value: 32768, unit: 'tokens' },
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '3:2', '2:3', '4:3', '3:4', '21:9', '9:21', 'match_input_image'],
        qualities: ['0.25 MP', '0.5 MP', '1 MP', '2 MP', '4 MP'],
      },
    },
    {
      id: 'bfl-flux-2-pro',
      name: 'Flux 2 Pro',
      generatorId: 'BlackForestLabs',
      modelId: 'flux-2-pro',
      category: 'image',
      promptLimit: { value: 32768, unit: 'tokens' },
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '3:2', '2:3', '4:3', '3:4', '21:9', '9:21', 'match_input_image'],
        qualities: ['0.25 MP', '0.5 MP', '1 MP', '2 MP', '4 MP'],
      },
    },
    {
      id: 'bfl-flux-2-flex',
      name: 'Flux 2 Flex',
      generatorId: 'BlackForestLabs',
      modelId: 'flux-2-flex',
      category: 'image',
      promptLimit: { value: 32768, unit: 'tokens' },
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '3:2', '2:3', '4:3', '3:4', '21:9', '9:21', 'match_input_image'],
        qualities: ['0.25 MP', '0.5 MP', '1 MP', '2 MP', '4 MP'],
        stepsOptions: [10, 20, 30, 40, 50],
        guidanceOptions: [1.5, 2.5, 3.5, 4.5, 6.0, 8.0, 10.0],
      },
    },
    {
      id: 'bfl-flux-2-klein-9b-preview',
      name: 'Flux 2 Klein 9B (Preview)',
      generatorId: 'BlackForestLabs',
      modelId: 'flux-2-klein-9b-preview',
      category: 'image',
      promptLimit: { value: 32768, unit: 'tokens' },
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '3:2', '2:3', '4:3', '3:4', '21:9', '9:21', 'match_input_image'],
        qualities: ['0.25 MP', '0.5 MP', '1 MP', '2 MP', '4 MP'],
      },
    },
    {
      id: 'bfl-flux-2-klein-9b',
      name: 'Flux 2 Klein 9B',
      generatorId: 'BlackForestLabs',
      modelId: 'flux-2-klein-9b',
      category: 'image',
      promptLimit: { value: 32768, unit: 'tokens' },
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '3:2', '2:3', '4:3', '3:4', '21:9', '9:21', 'match_input_image'],
        qualities: ['0.25 MP', '0.5 MP', '1 MP', '2 MP', '4 MP'],
      },
    },
    {
      id: 'bfl-flux-2-klein-4b',
      name: 'Flux 2 Klein 4B',
      generatorId: 'BlackForestLabs',
      modelId: 'flux-2-klein-4b',
      category: 'image',
      promptLimit: { value: 32768, unit: 'tokens' },
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '3:2', '2:3', '4:3', '3:4', '21:9', '9:21', 'match_input_image'],
        qualities: ['0.25 MP', '0.5 MP', '1 MP', '2 MP', '4 MP'],
      },
    },
  ],
  // Civitai projects pick their checkpoint from Civitai's catalog rather than a
  // fixed list, so the provider only holds the API token.
  Civitai: [],
  APIMart: [
    {
      id: 'apimart-kling-v4-image',
      name: 'Kling Image 4.0',
      generatorId: 'APIMart',
      modelId: 'kling-v4-image',
      category: 'image',
      promptLimit: { value: 21000, unit: 'characters' },
      options: { aspectRatios: ['auto', '16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9'], qualities: ['2K', '4K', '8K'], supportsReferenceImages: true },
    },
    {
      id: 'apimart-kling-v4-long-image',
      name: 'Kling Image 4.0 Webpage',
      generatorId: 'APIMart',
      modelId: 'kling-v4-long-image',
      modelVariant: 'webpage',
      category: 'image',
      promptLimit: { value: 71000, unit: 'characters' },
      options: { qualities: ['1K', '2K'], supportsReferenceImages: true },
    },
    {
      id: 'apimart-kling-v4-long-image-ecommerce',
      name: 'Kling Image 4.0 E-commerce',
      generatorId: 'APIMart',
      modelId: 'kling-v4-long-image',
      modelVariant: 'ecommerce',
      category: 'image',
      promptLimit: { value: 71000, unit: 'characters' },
      options: { qualities: ['1K', '2K'], supportsReferenceImages: true },
    },
    {
      id: 'apimart-nano-banana-3',
      name: 'Nano Banana 3',
      generatorId: 'APIMart',
      modelId: NANO_BANANA_3_MODEL_ID,
      category: 'image',
      options: { ...NANO_BANANA_3_GOOGLE_OPTIONS, aspectRatios: [...NANO_BANANA_3_ASPECT_RATIOS, 'auto'] },
    },
    {
      id: 'apimart-nano-banana-3-ext',
      name: 'Nano Banana 3 Ext',
      generatorId: 'APIMart',
      modelId: NANO_BANANA_3_EXT_MODEL_ID,
      category: 'image',
      options: { ...NANO_BANANA_3_GOOGLE_OPTIONS, aspectRatios: [...NANO_BANANA_3_ASPECT_RATIOS, 'auto'] },
    },
    {
      id: 'apimart-nano-banana-2-1',
      name: 'nano banana 2.1',
      generatorId: 'APIMart',
      modelId: 'gemini-nano-banana-2.1',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', '1:4', '4:1', '1:8', '8:1', 'auto'],
        qualities: ['1K', '2K', '4K'],
      },
    },
    {
      id: 'apimart-nano-banana-2-1-ext',
      name: 'nano banana 2.1 Ext',
      generatorId: 'APIMart',
      modelId: 'gemini-nano-banana-2.1-ext',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', '1:4', '4:1', '1:8', '8:1', 'auto'],
        qualities: ['1K', '2K', '4K'],
      },
    },
    {
      id: 'apimart-nano-banana-2',
      name: 'nano banana 2',
      generatorId: 'APIMart',
      modelId: 'gemini-3.1-flash-image-preview',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', '1:4', '4:1', '1:8', '8:1', 'auto'],
        qualities: ['1K', '0.5K', '2K', '4K'],
      },
    },
    {
      id: 'apimart-nano-banana-2-official',
      name: 'nano banana 2 Official',
      generatorId: 'APIMart',
      modelId: 'gemini-3.1-flash-image-preview-official',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', '1:4', '4:1', '1:8', '8:1', 'auto'],
        qualities: ['1K', '0.5K', '2K', '4K'],
      },
    },
    {
      id: 'apimart-nano-banana-2-lite',
      name: 'nano banana 2 Lite',
      generatorId: 'APIMart',
      modelId: 'gemini-3.1-flash-lite-image',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', 'auto'],
        qualities: ['1K'],
      },
    },
    {
      id: 'apimart-nano-banana-2-lite-ext',
      name: 'nano banana 2 Lite Ext',
      generatorId: 'APIMart',
      modelId: 'gemini-3.1-flash-lite-image-ext',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', 'auto'],
        qualities: ['1K'],
      },
    },
    {
      id: 'apimart-nano-banana-pro',
      name: 'nano banana Pro',
      generatorId: 'APIMart',
      modelId: 'gemini-3-pro-image-preview',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', 'auto'],
        qualities: ['1K', '2K', '4K'],
      },
    },
    {
      id: 'apimart-nano-banana-pro-official',
      name: 'nano banana Pro Official',
      generatorId: 'APIMart',
      modelId: 'gemini-3-pro-image-preview-official',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', 'auto'],
        qualities: ['1K', '2K', '4K'],
      },
    },
    {
      id: 'apimart-nano-banana',
      name: 'nano banana',
      generatorId: 'APIMart',
      modelId: 'gemini-2.5-flash-image-preview',
      category: 'image',
      promptLimit: { value: 1000, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', 'auto'],
        qualities: ['1K'],
      },
    },
    {
      id: 'apimart-nano-banana-official',
      name: 'nano banana Official',
      generatorId: 'APIMart',
      modelId: 'gemini-2.5-flash-image-preview-official',
      category: 'image',
      promptLimit: { value: 1000, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', 'auto'],
        qualities: ['1K'],
      },
    },
    {
      id: 'apimart-gpt-image-2-5-sunburst',
      name: 'GPT Image 2.5 Sunburst',
      generatorId: 'APIMart',
      modelId: 'gpt-image-2.5-sunburst',
      category: 'image',
      promptLimit: { value: 32000, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', '2:1', '1:2', '9:21', '3:1', '1:3', 'auto'],
        qualities: ['1K Auto', '1K Low', '1K Medium', '1K High', '1K XHigh', '1K Max', '2K Auto', '2K Low', '2K Medium', '2K High', '2K XHigh', '2K Max', '4K Auto', '4K Low', '4K Medium', '4K High', '4K XHigh', '4K Max'],
      },
    },
    {
      id: 'apimart-gpt-image-2-5-flare',
      name: 'GPT Image 2.5 Flare',
      generatorId: 'APIMart',
      modelId: 'gpt-image-2.5-flare',
      category: 'image',
      promptLimit: { value: 32000, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', '2:1', '1:2', '9:21', '3:1', '1:3', 'auto'],
        qualities: ['1K Auto', '1K Low', '1K Medium', '1K High', '1K XHigh', '1K Max', '2K Auto', '2K Low', '2K Medium', '2K High', '2K XHigh', '2K Max', '4K Auto', '4K Low', '4K Medium', '4K High', '4K XHigh', '4K Max'],
      },
    },
    {
      id: 'apimart-gpt-image-2-5-ext',
      name: 'GPT Image 2.5 Ext',
      generatorId: 'APIMart',
      modelId: 'gpt-image-2.5-ext',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', 'auto'],
        qualities: ['1K Flare', '1K Sunburst', '2K Flare', '2K Sunburst', '4K Flare', '4K Sunburst'],
      },
    },
    {
      id: 'apimart-gpt-image-2',
      name: 'GPT Image 2',
      generatorId: 'APIMart',
      modelId: 'gpt-image-2',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', '2:1', '1:2', '9:21', '3:1', '1:3', 'auto'],
        qualities: ['1K', '2K', '4K'],
      },
    },
    {
      id: 'apimart-gpt-image-2-official',
      name: 'GPT Image 2 Official',
      generatorId: 'APIMart',
      modelId: 'gpt-image-2-official',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', '2:1', '1:2', '9:21', '3:1', '1:3', 'auto'],
        qualities: ['1K Auto', '1K Low', '1K Medium', '1K High', '2K Auto', '2K Low', '2K Medium', '2K High', '4K Auto', '4K Low', '4K Medium', '4K High'],
      },
    },
    {
      id: 'apimart-gpt-image-1-official',
      name: 'GPT Image 1 Official',
      generatorId: 'APIMart',
      modelId: 'gpt-image-1-official',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '3:2', '2:3'],
        qualities: ['auto', 'low', 'medium', 'high'],
      },
    },
    {
      id: 'apimart-gpt-image-1-5-official',
      name: 'GPT Image 1.5 Official',
      generatorId: 'APIMart',
      modelId: 'gpt-image-1.5-official',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '3:2', '2:3'],
        qualities: ['auto', 'low', 'medium', 'high'],
      },
    },
    {
      id: 'apimart-gpt-4o-image',
      name: 'GPT-4o Image',
      generatorId: 'APIMart',
      modelId: 'gpt-4o-image',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '3:2', '2:3'],
      },
    },
    {
      id: 'apimart-seedream-5-0-pro',
      name: 'Seedream 5.0 Pro',
      generatorId: 'APIMart',
      modelId: 'seedream-5-0-pro',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '2:1', '1:2', '21:9', 'auto'],
        qualities: ['1K', '1.5K', '2K'],
      },
    },
    {
      id: 'apimart-seedream-5-0-flash',
      name: 'Seedream 5.0 Flash',
      generatorId: 'APIMart',
      modelId: 'seedream-5-0-flash',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '2:1', '1:2', '21:9', 'auto'],
        qualities: ['1K', '1.5K', '2K'],
      },
    },
    {
      id: 'apimart-seedream-5-0-lite',
      name: 'Seedream 5.0 Lite',
      generatorId: 'APIMart',
      modelId: 'seedream-5-0-lite',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '2:1', '1:2', '21:9', 'auto'],
        qualities: ['2K', '3K', '4K'],
      },
    },
    {
      id: 'apimart-seedream-4-5',
      name: 'Seedream 4.5',
      generatorId: 'APIMart',
      modelId: 'seedream-4.5',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '2:1', '1:2', '21:9', '9:21', 'auto'],
        qualities: ['2K', '4K'],
      },
    },
    {
      id: 'apimart-seedream-4-0',
      name: 'Seedream 4.0',
      generatorId: 'APIMart',
      modelId: 'seedream-4.0',
      category: 'image',
      promptLimit: { value: 1000, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '2:1', '1:2', '21:9', '9:21', 'auto'],
        qualities: ['2K', '1K', '4K'],
      },
    },
    {
      id: 'apimart-flux-3-image',
      name: 'FLUX 3 Image',
      generatorId: 'APIMart',
      modelId: 'flux-3-image',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '21:9', '2:1', '16:9', '3:2', '7:5', '4:3', '5:4', '4:5', '3:4', '5:7', '2:3', '9:16', '1:2', '9:21', 'auto'],
        qualities: ['1K', '768sq', '1.5K', '2K', '4K'],
      },
    },
    {
      id: 'apimart-flux-3-image-klein',
      name: 'FLUX 3 Image Klein',
      generatorId: 'APIMart',
      modelId: 'flux-3-image-klein',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '21:9', '2:1', '16:9', '3:2', '7:5', '4:3', '5:4', '4:5', '3:4', '5:7', '2:3', '9:16', '1:2', '9:21', 'auto'],
        qualities: ['1K', '768sq', '1.5K', '2K', '4K'],
      },
    },
    {
      id: 'apimart-flux-2-pro',
      name: 'FLUX.2 Pro',
      generatorId: 'APIMart',
      modelId: 'flux-2-pro',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9', '9:21', 'auto'],
        qualities: ['1MP', '2MP', '3MP', '4MP'],
      },
    },
    {
      id: 'apimart-flux-2-max',
      name: 'FLUX.2 Max',
      generatorId: 'APIMart',
      modelId: 'flux-2-max',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9', '9:21', 'auto'],
        qualities: ['1MP', '2MP', '3MP', '4MP'],
      },
    },
    {
      id: 'apimart-flux-2-flex',
      name: 'FLUX.2 Flex',
      generatorId: 'APIMart',
      modelId: 'flux-2-flex',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9', '9:21', 'auto'],
        qualities: ['1MP', '2MP', '3MP', '4MP'],
      },
    },
    {
      id: 'apimart-flux-kontext-pro',
      name: 'FLUX Kontext Pro',
      generatorId: 'APIMart',
      modelId: 'flux-kontext-pro',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9', '9:21', 'auto'],
      },
    },
    {
      id: 'apimart-flux-kontext-max',
      name: 'FLUX Kontext Max',
      generatorId: 'APIMart',
      modelId: 'flux-kontext-max',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9', '9:21', 'auto'],
      },
    },
    {
      id: 'apimart-hy-image-v3-5-preview',
      name: 'HY Image 3.5 Preview',
      generatorId: 'APIMart',
      modelId: 'hy-image-v3.5-preview',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', 'auto'],
        qualities: ['1K', '2K', '4K'],
      },
    },
    {
      id: 'apimart-muse-image-ext',
      name: 'Muse Image Ext',
      generatorId: 'APIMart',
      modelId: 'muse-image-ext',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', 'auto'],
      },
    },
    {
      id: 'apimart-muse-image-2-ext',
      name: 'Muse Image 2.0 Ext',
      generatorId: 'APIMart',
      modelId: 'muse-image-2-ext',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', '1:4', '4:1', 'auto'],
        qualities: ['1K', '2K'],
      },
    },
    {
      id: 'apimart-mai-image-2-6',
      name: 'MAI Image 2.6',
      generatorId: 'APIMart',
      modelId: 'mai-image-2.6',
      category: 'image',
      promptLimit: { value: 32000, unit: 'tokens' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', '1:4', '4:1', '1:2', '2:1', 'auto'],
        qualities: ['1K', '2K'],
      },
    },
    {
      id: 'apimart-mai-image-2-6-flash',
      name: 'MAI Image 2.6 Flash',
      generatorId: 'APIMart',
      modelId: 'mai-image-2.6-flash',
      category: 'image',
      promptLimit: { value: 32000, unit: 'tokens' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', '1:4', '4:1', '1:2', '2:1', 'auto'],
        qualities: ['1K', '2K'],
      },
    },
    {
      id: 'apimart-qwen-image-3-0',
      name: 'Qwen Image 3.0',
      generatorId: 'APIMart',
      modelId: 'qwen-image-3.0',
      category: 'image',
      promptLimit: { value: 4500, unit: 'tokens' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3'],
        qualities: ['1K', '2K'],
      },
    },
    {
      id: 'apimart-qwen-image-3-0-pro',
      name: 'Qwen Image 3.0 Pro',
      generatorId: 'APIMart',
      modelId: 'qwen-image-3.0-pro',
      category: 'image',
      promptLimit: { value: 4500, unit: 'tokens' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3'],
        qualities: ['1K', '2K'],
      },
    },
    {
      id: 'apimart-qwen-image-2-0',
      name: 'Qwen Image 2.0',
      generatorId: 'APIMart',
      modelId: 'qwen-image-2.0',
      category: 'image',
      promptLimit: { value: 800, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3'],
        qualities: ['1K', '2K'],
      },
    },
    {
      id: 'apimart-qwen-image-2-0-pro',
      name: 'Qwen Image 2.0 Pro',
      generatorId: 'APIMart',
      modelId: 'qwen-image-2.0-pro',
      category: 'image',
      promptLimit: { value: 800, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3'],
        qualities: ['1K', '2K'],
      },
    },
    {
      id: 'apimart-z-image-turbo',
      name: 'Z Image Turbo',
      generatorId: 'APIMart',
      modelId: 'z-image-turbo',
      category: 'image',
      promptLimit: { value: 800, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3'],
        qualities: ['1K', '2K'],
        supportsReferenceImages: false,
      },
    },
    {
      id: 'apimart-grok-imagine-image-2-0',
      name: 'Grok Imagine Image 2.0',
      generatorId: 'APIMart',
      modelId: 'grok-imagine-image-2.0',
      category: 'image',
      promptLimit: { value: 8000, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '9:19.5', '19.5:9', '9:20', '20:9', '1:2', '2:1', 'auto'],
        qualities: ['1K Medium', '1K Low', '2K Medium', '2K Low'],
      },
    },
    {
      id: 'apimart-grok-imagine-2-0-ext',
      name: 'Grok Imagine 2.0 Ext',
      generatorId: 'APIMart',
      modelId: 'grok-imagine-2.0-ext',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3'],
        supportsReferenceImages: false,
      },
    },
    {
      id: 'apimart-grok-imagine-image',
      name: 'Grok Imagine Image',
      generatorId: 'APIMart',
      modelId: 'grok-imagine-image',
      category: 'image',
      promptLimit: { value: 8000, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '9:19.5', '19.5:9', '9:20', '20:9', '1:2', '2:1', 'auto'],
        qualities: ['1K', '2K'],
      },
    },
    {
      id: 'apimart-grok-imagine-image-quality',
      name: 'Grok Imagine Image Quality',
      generatorId: 'APIMart',
      modelId: 'grok-imagine-image-quality',
      category: 'image',
      promptLimit: { value: 8000, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '9:19.5', '19.5:9', '9:20', '20:9', '1:2', '2:1', 'auto'],
        qualities: ['1K', '2K'],
      },
    },
    {
      id: 'apimart-grok-imagine-1-5',
      name: 'Grok Imagine 1.5',
      generatorId: 'APIMart',
      modelId: 'grok-imagine-1.5-apimart',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '3:2', '2:3'],
      },
    },
    {
      id: 'apimart-wan-2-7-image-pro',
      name: 'Wan 2.7 Image Pro',
      generatorId: 'APIMart',
      modelId: 'wan2.7-image-pro',
      category: 'image',
      promptLimit: { value: 5000, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3'],
        qualities: ['2K', '1K', '4K'],
      },
    },
    {
      id: 'apimart-wan-2-7-image',
      name: 'Wan 2.7 Image',
      generatorId: 'APIMart',
      modelId: 'wan2.7-image',
      category: 'image',
      promptLimit: { value: 5000, unit: 'characters' },
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3'],
        qualities: ['2K', '1K'],
      },
    },
    {
      id: 'apimart-imagen-4-0',
      name: 'Imagen 4.0',
      generatorId: 'APIMart',
      modelId: 'imagen-4.0-apimart',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4'],
        supportsReferenceImages: false,
      },
    },
    {
      id: 'apimart-midjourney',
      name: 'Midjourney',
      generatorId: 'APIMart',
      modelId: 'midjourney',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '4:5', '5:4', '21:9', 'auto'],
      },
    },
    {
      id: 'apimart-gpt-image-2-6', name: 'GPT Image 2.6', generatorId: 'APIMart',
      modelId: 'gpt-image-2.6', category: 'image',
      options: {
        aspectRatios: ['auto', '1:1', '3:2', '2:3', '16:9', '9:16', '4:3', '3:4', '4:5', '5:4'],
        qualities: ['1K Auto', '1K Low', '1K Medium', '1K High', '2K Auto', '2K Low', '2K Medium', '2K High', '4K Auto', '4K Low', '4K Medium', '4K High'],
      },
    },
    {
      id: 'apimart-mai-image-2-7', name: 'MAI Image 2.7', generatorId: 'APIMart',
      modelId: 'mai-image-2.7', category: 'image', options: { supportsReferenceImages: true },
    },
    {
      id: 'apimart-seedream-5-5', name: 'Seedream 5.5', generatorId: 'APIMart',
      modelId: 'seedream-5.5', category: 'image',
      options: {
        aspectRatios: ['1:1', 'auto', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '2:1', '1:2', '21:9'],
        qualities: ['1K', '1.5K', '2K'],
      },
    },
    {
      id: 'apimart-minimax-h3-image', name: 'MiniMax H3 Image', generatorId: 'APIMart',
      modelId: 'minimax-h3-image', category: 'image',
      promptLimit: { value: 32000, unit: 'characters' },
      options: {
        aspectRatios: ['auto', '1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9', '9:21', '3:1', '1:3'],
        qualities: ['2K', '1K', '4K'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'apimart-minimax-h3-image-highspeed', name: 'MiniMax H3 Image Highspeed', generatorId: 'APIMart',
      modelId: 'minimax-h3-image-highspeed', category: 'image',
      promptLimit: { value: 32000, unit: 'characters' },
      options: {
        aspectRatios: ['auto', '1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9', '9:21', '3:1', '1:3'],
        qualities: ['2K', '1K', '4K'],
        supportsReferenceImages: true,
      },
    },
    ...APIMART_TEXT_MODELS,
    ...APIMART_VIDEO_MODELS,
    ...APIMART_AUDIO_MODELS,
  ],
  AzureFoundry: [
    // --- Image models ---
    {
      id: 'azure-foundry-mai-image-2-7',
      name: 'MAI-Image 2.7',
      generatorId: 'AzureFoundry',
      modelId: 'MAI-Image-2.7',
      modelVariant: 'mai',
      category: 'image',
      options: {
        aspectRatios: ['1024x1024', '1536x1024', '1024x1536', 'auto'],
        qualities: ['medium', 'high', 'auto'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'azure-foundry-mai-image-2-7-flash',
      name: 'MAI-Image 2.7 Flash',
      generatorId: 'AzureFoundry',
      modelId: 'MAI-Image-2.7-Flash',
      modelVariant: 'mai',
      category: 'image',
      options: {
        aspectRatios: ['1024x1024', '1536x1024', '1024x1536', 'auto'],
        qualities: ['medium', 'high', 'auto'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'azure-foundry-gpt-image-2-5-sunburst',
      name: 'GPT Image 2.5 Sunburst',
      generatorId: 'AzureFoundry',
      modelId: 'gpt-image-2.5-sunburst',
      modelVariant: 'openai',
      category: 'image',
      options: {
        aspectRatios: ['1024x1024', '1536x1024', '1024x1536', '2048x2048', '2048x1152', '1152x2048', '3840x2160', '2160x3840', 'auto'],
        qualities: ['low', 'medium', 'high', 'xhigh', 'max', 'auto'],
        backgrounds: ['transparent', 'opaque', 'auto'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'azure-foundry-gpt-image-2-5-flare',
      name: 'GPT Image 2.5 Flare',
      generatorId: 'AzureFoundry',
      modelId: 'gpt-image-2.5-flare',
      modelVariant: 'openai',
      category: 'image',
      options: {
        aspectRatios: ['1024x1024', '1536x1024', '1024x1536', '2048x2048', '2048x1152', '1152x2048', '3840x2160', '2160x3840', 'auto'],
        qualities: ['low', 'medium', 'high', 'xhigh', 'max', 'auto'],
        backgrounds: ['transparent', 'opaque', 'auto'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'azure-foundry-gpt-image-2',
      name: 'GPT Image 2',
      generatorId: 'AzureFoundry',
      modelId: 'gpt-image-2',
      modelVariant: 'openai',
      category: 'image',
      options: {
        aspectRatios: ['1024x1024', '1536x1024', '1024x1536', 'auto'],
        qualities: ['low', 'medium', 'high', 'auto'],
        backgrounds: ['transparent', 'opaque', 'auto'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'azure-foundry-gpt-image-1-mini',
      name: 'GPT Image 1 Mini',
      generatorId: 'AzureFoundry',
      modelId: 'gpt-image-1-mini',
      modelVariant: 'openai',
      category: 'image',
      options: {
        aspectRatios: ['1024x1024', '1536x1024', '1024x1536', 'auto'],
        qualities: ['low', 'medium', 'high', 'auto'],
        backgrounds: ['transparent', 'opaque', 'auto'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'azure-foundry-flux-2-pro',
      name: 'FLUX.2 Pro',
      generatorId: 'AzureFoundry',
      modelId: 'FLUX.2-pro',
      modelVariant: 'bfl-flux-2-pro',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '3:2', '2:3', '4:3', '3:4'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'azure-foundry-flux-2-flex',
      name: 'FLUX.2 Flex',
      generatorId: 'AzureFoundry',
      modelId: 'FLUX.2-flex',
      modelVariant: 'bfl-flux-2-flex',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '3:2', '2:3', '4:3', '3:4'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'azure-foundry-flux-1-kontext-pro',
      name: 'FLUX.1 Kontext Pro',
      generatorId: 'AzureFoundry',
      modelId: 'FLUX.1-Kontext-pro',
      modelVariant: 'openai',
      category: 'image',
      options: {
        aspectRatios: ['1024x1024', '1536x1024', '1024x1536', 'auto'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'azure-foundry-flux-1-1-pro',
      name: 'FLUX 1.1 Pro',
      generatorId: 'AzureFoundry',
      modelId: 'FLUX-1.1-pro',
      modelVariant: 'openai',
      category: 'image',
      options: {
        aspectRatios: ['1024x1024', '1536x1024', '1024x1536', 'auto'],
      },
    },
    // --- Video models ---
    {
      id: 'azure-foundry-sora-2-video',
      name: 'Sora 2',
      generatorId: 'AzureFoundry',
      modelId: 'sora-2',
      modelVariant: 'sora',
      category: 'video',
      options: {
        aspectRatios: ['16:9', '9:16', '1:1'],
        resolutions: ['720p', '1080p'],
        durations: [5, 8, 10, 12],
        supportsReferenceImages: true,
      },
    },
    // --- Text models ---
    {
      id: 'azure-foundry-gpt-6-2-astra-text',
      name: 'GPT-6.2 Astra',
      generatorId: 'AzureFoundry',
      modelId: 'gpt-6.2-astra',
      modelVariant: 'openai',
      category: 'text',
      promptLimit: { value: 1050000, unit: 'tokens' },
      options: { maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 128000], supportsReferenceImages: true },
    },
    {
      id: 'azure-foundry-gpt-6-2-sol-text',
      name: 'GPT-6.2 Sol',
      generatorId: 'AzureFoundry',
      modelId: 'gpt-6.2-sol',
      modelVariant: 'openai',
      category: 'text',
      promptLimit: { value: 1050000, unit: 'tokens' },
      options: { maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 128000], supportsReferenceImages: true },
    },
    {
      id: 'azure-foundry-gpt-6-1-sol-text',
      name: 'GPT-6.1 Sol',
      generatorId: 'AzureFoundry',
      modelId: 'gpt-6.1-sol',
      modelVariant: 'openai',
      category: 'text',
      promptLimit: { value: 1050000, unit: 'tokens' },
      options: { maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 128000], supportsReferenceImages: true },
    },
    {
      id: 'azure-foundry-gpt-6-1-terra-text',
      name: 'GPT-6.1 Terra',
      generatorId: 'AzureFoundry',
      modelId: 'gpt-6.1-terra',
      modelVariant: 'openai',
      category: 'text',
      promptLimit: { value: 1050000, unit: 'tokens' },
      options: { maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 128000], supportsReferenceImages: true },
    },
    {
      id: 'azure-foundry-gpt-6-astra-text',
      name: 'GPT-6 Astra',
      generatorId: 'AzureFoundry',
      modelId: 'gpt-6-astra',
      modelVariant: 'openai',
      category: 'text',
      promptLimit: { value: 1050000, unit: 'tokens' },
      options: { maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 128000], supportsReferenceImages: true },
    },
    {
      id: 'azure-foundry-gpt-6-luna-text',
      name: 'GPT-6 Luna',
      generatorId: 'AzureFoundry',
      modelId: 'gpt-6-luna',
      modelVariant: 'openai',
      category: 'text',
      promptLimit: { value: 1050000, unit: 'tokens' },
      options: { maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 128000], supportsReferenceImages: true },
    },
    {
      id: 'azure-foundry-model-router-text',
      name: 'Foundry Model Router',
      generatorId: 'AzureFoundry',
      modelId: 'model-router',
      modelVariant: 'openai',
      category: 'text',
      options: { temperatures: [0.0, 0.3, 0.7, 1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384], supportsReferenceImages: true },
    },
    {
      id: 'azure-foundry-deepseek-r1-text',
      name: 'DeepSeek R1',
      generatorId: 'AzureFoundry',
      modelId: 'DeepSeek-R1',
      modelVariant: 'openai',
      category: 'text',
      options: { temperatures: [0.0, 0.3, 0.6, 0.7, 1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768] },
    },
    {
      id: 'azure-foundry-deepseek-v4-pro-text',
      name: 'DeepSeek V4 Pro',
      generatorId: 'AzureFoundry',
      modelId: 'DeepSeek-V4-Pro',
      modelVariant: 'openai',
      category: 'text',
      options: { temperatures: [0.0, 0.3, 0.7, 1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768] },
    },
    {
      id: 'azure-foundry-deepseek-v4-1-flash-text',
      name: 'DeepSeek V4.1 Flash',
      generatorId: 'AzureFoundry',
      modelId: 'DeepSeek-V4.1-Flash',
      modelVariant: 'openai',
      category: 'text',
      options: { temperatures: [0.0, 0.3, 0.7, 1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768] },
    },
    {
      id: 'azure-foundry-grok-4-7-text',
      name: 'Grok 4.7',
      generatorId: 'AzureFoundry',
      modelId: 'grok-4.7',
      modelVariant: 'openai',
      category: 'text',
      options: { temperatures: [0.0, 0.3, 0.7, 1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768], supportsReferenceImages: true },
    },
    {
      id: 'azure-foundry-kimi-k3-1-pro-text',
      name: 'Kimi K3.1 Pro',
      generatorId: 'AzureFoundry',
      modelId: 'Kimi-K3.1-Pro',
      modelVariant: 'openai',
      category: 'text',
      options: { maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768] },
    },
    {
      id: 'azure-foundry-kimi-k2-7-code-text',
      name: 'Kimi K2.7 Code',
      generatorId: 'AzureFoundry',
      modelId: 'Kimi-K2.7-Code',
      modelVariant: 'openai',
      category: 'text',
      options: { temperatures: [0.0, 0.3, 0.7, 1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768] },
    },
    {
      id: 'azure-foundry-minimax-m3-text',
      name: 'MiniMax M3',
      generatorId: 'AzureFoundry',
      modelId: 'MiniMax-M3',
      modelVariant: 'openai',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: { temperatures: [0.0, 0.3, 0.7, 1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768], supportsReferenceImages: true },
    },
    {
      id: 'azure-foundry-minimax-m2-5-text',
      name: 'MiniMax M2.5',
      generatorId: 'AzureFoundry',
      modelId: 'MiniMax-M2.5',
      modelVariant: 'openai',
      category: 'text',
      options: { temperatures: [0.0, 0.3, 0.7, 1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768] },
    },
    {
      id: 'azure-foundry-claude-opus-5-5-text',
      name: 'Claude Opus 5.5',
      generatorId: 'AzureFoundry',
      modelId: 'claude-opus-5-5',
      modelVariant: 'anthropic',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: { temperatures: [1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072], supportsReferenceImages: true },
    },
    {
      id: 'azure-foundry-claude-sonnet-5-5-text',
      name: 'Claude Sonnet 5.5',
      generatorId: 'AzureFoundry',
      modelId: 'claude-sonnet-5-5',
      modelVariant: 'anthropic',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: { temperatures: [1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072], supportsReferenceImages: true },
    },
    {
      id: 'azure-foundry-claude-fable-5-2-text',
      name: 'Claude Fable 5.2',
      generatorId: 'AzureFoundry',
      modelId: 'claude-fable-5-2',
      modelVariant: 'anthropic',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: { temperatures: [1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072], supportsReferenceImages: true },
    },
    // --- Audio / TTS models ---
    {
      id: 'azure-foundry-gpt-4o-mini-tts-audio',
      name: 'GPT-4o Mini TTS',
      generatorId: 'AzureFoundry',
      modelId: 'gpt-4o-mini-tts',
      modelVariant: 'openai-tts',
      category: 'audio',
      promptLimit: { value: 4096, unit: 'characters' },
      options: {
        audioGenerationKind: 'tts',
        audioFormats: ['mp3', 'wav', 'aac'],
        voices: ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'onyx', 'nova', 'sage', 'shimmer', 'verse', 'marin', 'cedar'],
        supportsMultiSpeaker: false,
      },
    },
    {
      id: 'azure-foundry-tts-1-hd-audio',
      name: 'TTS-1 HD',
      generatorId: 'AzureFoundry',
      modelId: 'tts-1-hd',
      modelVariant: 'openai-tts',
      category: 'audio',
      promptLimit: { value: 4096, unit: 'characters' },
      options: {
        audioGenerationKind: 'tts',
        audioFormats: ['mp3', 'wav', 'aac'],
        voices: ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'onyx', 'nova', 'sage', 'shimmer'],
        supportsMultiSpeaker: false,
      },
    },
    {
      id: 'azure-foundry-tts-1-audio',
      name: 'TTS-1',
      generatorId: 'AzureFoundry',
      modelId: 'tts-1',
      modelVariant: 'openai-tts',
      category: 'audio',
      promptLimit: { value: 4096, unit: 'characters' },
      options: {
        audioGenerationKind: 'tts',
        audioFormats: ['mp3', 'wav', 'aac'],
        voices: ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'onyx', 'nova', 'sage', 'shimmer'],
        supportsMultiSpeaker: false,
      },
    },
  ],
  OpenRouter: [
    // --- Text / Assistant / Vision models ---
    {
      id: 'openrouter-gpt-6-2-astra-text',
      name: 'GPT-6.2 Astra',
      generatorId: 'OpenRouter',
      modelId: 'openai/gpt-6.2-astra',
      category: 'text',
      promptLimit: { value: 1050000, unit: 'tokens' },
      options: { maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 128000], supportsReferenceImages: true },
    },
    {
      id: 'openrouter-gpt-6-2-sol-text',
      name: 'GPT-6.2 Sol',
      generatorId: 'OpenRouter',
      modelId: 'openai/gpt-6.2-sol',
      category: 'text',
      promptLimit: { value: 1050000, unit: 'tokens' },
      options: { maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 128000], supportsReferenceImages: true },
    },
    {
      id: 'openrouter-gpt-6-1-terra-text',
      name: 'GPT-6.1 Terra',
      generatorId: 'OpenRouter',
      modelId: 'openai/gpt-6.1-terra',
      category: 'text',
      promptLimit: { value: 1050000, unit: 'tokens' },
      options: { maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 128000], supportsReferenceImages: true },
    },
    {
      id: 'openrouter-claude-opus-5-5-text',
      name: 'Claude Opus 5.5',
      generatorId: 'OpenRouter',
      modelId: 'anthropic/claude-opus-5.5',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: { temperatures: [1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072], supportsReferenceImages: true },
    },
    {
      id: 'openrouter-claude-sonnet-5-5-text',
      name: 'Claude Sonnet 5.5',
      generatorId: 'OpenRouter',
      modelId: 'anthropic/claude-sonnet-5.5',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: { temperatures: [1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072], supportsReferenceImages: true },
    },
    {
      id: 'openrouter-claude-haiku-5-5-text',
      name: 'Claude Haiku 5.5',
      generatorId: 'OpenRouter',
      modelId: 'anthropic/claude-haiku-5.5',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: { temperatures: [1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072], supportsReferenceImages: true },
    },
    {
      id: 'openrouter-claude-fable-5-2-text',
      name: 'Claude Fable 5.2',
      generatorId: 'OpenRouter',
      modelId: 'anthropic/claude-fable-5.2',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: { temperatures: [1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072], supportsReferenceImages: true },
    },
    {
      id: 'openrouter-gemini-helium-text',
      name: 'Gemini Helium',
      generatorId: 'OpenRouter',
      modelId: 'google/gemini-helium',
      category: 'text',
      promptLimit: { value: 1048576, unit: 'tokens' },
      options: {
        // Gemini Helium runs on Google's tuned sampling; temperature is not sent.
        temperatures: [1.0],
        maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'openrouter-gemini-4-neon-text',
      name: 'Gemini 4 Neon',
      generatorId: 'OpenRouter',
      modelId: 'google/gemini-4-neon',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: { temperatures: [0.0, 0.3, 0.7, 1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536], supportsReferenceImages: true },
    },
    {
      id: 'openrouter-gemini-4-carbon-text',
      name: 'Gemini 4 Carbon',
      generatorId: 'OpenRouter',
      modelId: 'google/gemini-4-carbon',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: { temperatures: [0.0, 0.3, 0.7, 1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536], supportsReferenceImages: true },
    },
    {
      id: 'openrouter-gemini-3-8-flash-text',
      name: 'Gemini 3.8 Flash',
      generatorId: 'OpenRouter',
      modelId: 'google/gemini-3.8-flash',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: { temperatures: [0.0, 0.3, 0.7, 1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536], supportsReferenceImages: true },
    },
    {
      id: 'openrouter-grok-4-7-text',
      name: 'Grok 4.7',
      generatorId: 'OpenRouter',
      modelId: 'x-ai/grok-4.7',
      category: 'text',
      options: { temperatures: [0.0, 0.3, 0.7, 1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768], supportsReferenceImages: true },
    },
    {
      id: 'openrouter-deepseek-r1-text',
      name: 'DeepSeek R1',
      generatorId: 'OpenRouter',
      modelId: 'deepseek/deepseek-r1',
      category: 'text',
      options: { temperatures: [0.0, 0.3, 0.6, 0.7, 1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768] },
    },
    {
      id: 'openrouter-deepseek-v4-1-flash-text',
      name: 'DeepSeek V4.1 Flash',
      generatorId: 'OpenRouter',
      modelId: 'deepseek/deepseek-v4.1-flash',
      category: 'text',
      options: { temperatures: [0.0, 0.3, 0.7, 1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768] },
    },
    {
      id: 'openrouter-kimi-k3-1-pro-text',
      name: 'Kimi K3.1 Pro',
      generatorId: 'OpenRouter',
      modelId: 'moonshotai/kimi-k3.1-pro',
      category: 'text',
      options: { maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768] },
    },
    {
      id: 'openrouter-minimax-m3-text',
      name: 'MiniMax M3',
      generatorId: 'OpenRouter',
      modelId: 'minimax/minimax-m3',
      category: 'text',
      promptLimit: { value: 1000000, unit: 'tokens' },
      options: { temperatures: [0.0, 0.3, 0.7, 1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768], supportsReferenceImages: true },
    },
    {
      id: 'openrouter-minimax-m2-5-text',
      name: 'MiniMax M2.5',
      generatorId: 'OpenRouter',
      modelId: 'minimax/minimax-m2.5',
      category: 'text',
      options: { temperatures: [0.0, 0.3, 0.7, 1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768] },
    },
    {
      id: 'openrouter-qwen4-max-text',
      name: 'Qwen4 Max',
      generatorId: 'OpenRouter',
      modelId: 'qwen/qwen4-max',
      category: 'text',
      options: { maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768], supportsReferenceImages: true },
    },
    {
      id: 'openrouter-qwen3-8-flash-text',
      name: 'Qwen3.8 Flash',
      generatorId: 'OpenRouter',
      modelId: 'qwen/qwen3.8-flash',
      category: 'text',
      options: { temperatures: [0.0, 0.3, 0.7, 1.0], maxTokenOptions: [256, 512, 1024, 2048, 4096, 8192, 16384, 32768], supportsReferenceImages: true },
    },
    // --- Image models ---
    {
      id: 'openrouter-nano-banana-3-image',
      name: 'Nano Banana 3',
      generatorId: 'OpenRouter',
      modelId: `google/${NANO_BANANA_3_MODEL_ID}`,
      category: 'image',
      options: {
        aspectRatios: NANO_BANANA_3_ASPECT_RATIOS,
        qualities: ['1K', '2K', '4K'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'openrouter-nano-banana-2-1-image',
      name: 'nano banana 2.1',
      generatorId: 'OpenRouter',
      modelId: 'google/gemini-nano-banana-2.1',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'],
        qualities: ['1K', '2K', '4K'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'openrouter-nano-banana-pro-image',
      name: 'nano banana Pro',
      generatorId: 'OpenRouter',
      modelId: 'google/gemini-3-pro-image',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'],
        qualities: ['1K', '2K', '4K'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'openrouter-gpt-image-2-5-sunburst-image',
      name: 'GPT Image 2.5 Sunburst',
      generatorId: 'OpenRouter',
      modelId: 'openai/gpt-image-2.5-sunburst',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '3:2', '2:3', '16:9', '9:16'],
        qualities: ['1K', '2K', '4K'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'openrouter-gpt-image-2-5-flare-image',
      name: 'GPT Image 2.5 Flare',
      generatorId: 'OpenRouter',
      modelId: 'openai/gpt-image-2.5-flare',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '3:2', '2:3', '16:9', '9:16'],
        qualities: ['1K', '2K', '4K'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'openrouter-gpt-image-2-image',
      name: 'GPT Image 2',
      generatorId: 'OpenRouter',
      modelId: 'openai/gpt-image-2',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '3:2', '2:3', '16:9', '9:16'],
        qualities: ['1K', '2K'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'openrouter-flux-3-1-image',
      name: 'FLUX 3.1 Image',
      generatorId: 'OpenRouter',
      modelId: 'black-forest-labs/flux-3.1-image',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '3:2', '2:3', '4:3', '3:4'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'openrouter-flux-2-pro-image',
      name: 'FLUX.2 Pro',
      generatorId: 'OpenRouter',
      modelId: 'black-forest-labs/flux-2-pro',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '3:2', '2:3', '4:3', '3:4'],
        supportsReferenceImages: true,
      },
    },
    {
      id: 'openrouter-flux-2-flex-image',
      name: 'FLUX.2 Flex',
      generatorId: 'OpenRouter',
      modelId: 'black-forest-labs/flux-2-flex',
      category: 'image',
      options: {
        aspectRatios: ['1:1', '16:9', '9:16', '3:2', '2:3', '4:3', '3:4'],
        supportsReferenceImages: true,
      },
    },
  ],
};

// Attach verified documentation and model page URLs onto every bundled entry so
// custom aliases and provider record projections inherit them automatically.
for (const models of Object.values(PROVIDER_MODELS_MAP)) {
  for (const model of models) {
    const links = MODEL_DOCS_MAP[model.id];
    if (links) {
      model.docsUrl = links.docsUrl;
      if (links.modelPageUrl) model.modelPageUrl = links.modelPageUrl;
    }
  }
}

/**
 * Helper to get all text-category models for a given provider type (static catalog).
 */
export function getTextModelsForProvider(providerType: ProviderType): ModelConfig[] {
  return (PROVIDER_MODELS_MAP[providerType] || []).filter((m) => m.category === 'text');
}

/**
 * Enabled text-category models on a specific configured provider instance.
 * Respects per-provider disabled models, custom variants, and Azure Foundry
 * manual activation + deployment IDs.
 */
export function getEnabledTextModelsForProvider(provider: Pick<Provider, 'type' | 'models'>): ModelConfig[] {
  if (Array.isArray(provider.models)) {
    return provider.models.filter((m) => m.category === 'text');
  }
  return getTextModelsForProvider(provider.type);
}

/**
 * Provider types whose text generator sends `refImagesBase64` to the model, so
 * their text models can read an image. Keep in step with
 * `server/generators/*-text-generator.ts`.
 */
export const IMAGE_INPUT_TEXT_PROVIDER_TYPES: readonly ProviderType[] = ['GoogleAI', 'VertexAI', 'OpenAI', 'Claude', 'Grok', 'MiniMax', 'APIMart', 'AzureFoundry', 'OpenRouter'];

export function providerAcceptsImageInput(providerType: ProviderType): boolean {
  return IMAGE_INPUT_TEXT_PROVIDER_TYPES.includes(providerType);
}

/** Bounds of the auto-tagging concurrency limit: tagging requests in flight at once, per user. */
export const AUTO_TAG_CONCURRENCY_LIMIT = { min: 1, max: 16, default: 2 } as const;

/** A user's auto-tagging settings. No provider means auto-tagging is off. */
export interface AutoTagSettings {
  providerId: string | null;
  modelConfigId: string | null;
  concurrencyLimit: number;
}

/** Where an auto-tagging run works: one project's album, or one library. */
export type AutoTagScope = { kind: 'album'; projectId: string } | { kind: 'library'; libraryId: string };

/**
 * Progress of the auto-tagging run in one album or library. A run starts when
 * items are queued while none are, and its failures stay listed until they
 * are retried or dismissed.
 */
export interface AutoTagRunStatus {
  active: boolean;
  total: number;
  completed: number;
  pending: number;
  running: number;
  failures: { itemId: string; error: string }[];
}

/**
 * Resolve custom model variants into full ModelConfig entries.
 * Each variant clones the base model's options but uses its own name and modelId.
 */
export function resolveCustomModels(
  providerType: ProviderType,
  aliases: CustomModelAlias[]
): ModelConfig[] {
  const baseModels = PROVIDER_MODELS_MAP[providerType] || [];
  return aliases
    .map((alias) => {
      if (!alias.customModelId || !alias.customName || !alias.baseModelId) return null;
      const base = baseModels.find((m) => m.id === alias.baseModelId);
      if (!base) return null;
      return {
        ...base,
        id: `custom-${alias.customModelId}`,
        name: alias.customName,
        modelId: alias.customModelId,
      };
    })
    .filter((m): m is ModelConfig => m !== null);
}

/** Providers whose models stay disabled by default and must be added/enabled manually. */
export function isManualModelActivationProvider(providerType: ProviderType): boolean {
  return providerType === 'AzureFoundry' || providerType === 'OpenRouter';
}

/** Providers whose enabled models require an explicit user-supplied deployment ID (Azure Foundry). */
export function isDeploymentIdRequiredProvider(providerType: ProviderType): boolean {
  return providerType === 'AzureFoundry';
}

/** Normalize raw persisted provider model settings JSON into a clean typed map. */
export function parseProviderModelSettings(raw: unknown): ProviderModelSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: ProviderModelSettings = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    if (typeof entry.enabled !== 'boolean') continue;
    const deploymentId = typeof entry.deploymentId === 'string' && entry.deploymentId.trim() ? entry.deploymentId.trim() : undefined;
    result[key] = deploymentId ? { enabled: entry.enabled, deploymentId } : { enabled: entry.enabled };
  }
  return result;
}

/** Whether a model is enabled on a provider given its type and saved per-model overrides. */
export function isProviderModelEnabled(
  providerType: ProviderType,
  modelConfigId: string,
  settings?: ProviderModelSettings | null,
  options?: { isCustom?: boolean }
): boolean {
  const override = settings?.[modelConfigId];
  if (options?.isCustom) {
    return override?.enabled !== false;
  }
  if (isManualModelActivationProvider(providerType)) {
    return override?.enabled === true;
  }
  return override?.enabled !== false;
}

/** The models a Remix Runner provider record holds: what its runners offer. */
function runnerProviderModels(models: unknown): ModelConfig[] {
  return Array.isArray(models) ? (models as ModelConfig[]).filter((model) => typeof model?.id === 'string' && !!model.options) : [];
}

/**
 * Full catalog of bundled + custom models for a provider record, with any
 * saved deploymentId applied, regardless of enabled/disabled state.
 */
export function getAllProviderRecordModels(providerRecord: {
  type: string;
  models?: unknown;
  modelSettings?: unknown;
}): ModelConfig[] {
  const providerType = providerRecord.type as ProviderType;
  if (providerType === 'RemixRunner') return runnerProviderModels(providerRecord.models);
  const settings = parseProviderModelSettings(providerRecord.modelSettings);
  const baseModels = (PROVIDER_MODELS_MAP[providerType] || []).map((model) => {
    const deploymentId = settings[model.id]?.deploymentId?.trim();
    if (deploymentId && deploymentId !== model.modelId) {
      return { ...model, modelId: deploymentId };
    }
    return model;
  });
  const customAliases = Array.isArray(providerRecord.models) ? providerRecord.models : [];
  return [...baseModels, ...resolveCustomModels(providerType, customAliases)];
}

/** Every model of a provider as the API returns it, disabled ones included. */
export function getAllProviderModels(provider: Pick<Provider, 'type' | 'models' | 'customModels' | 'modelSettings'>): ModelConfig[] {
  return getAllProviderRecordModels({ ...provider, models: provider.type === 'RemixRunner' ? provider.models : provider.customModels });
}

/** A provider record's enabled bundled models plus enabled custom variants saved on it. */
export function getProviderRecordModels(providerRecord: {
  type: string;
  models?: unknown;
  modelSettings?: unknown;
}): ModelConfig[] {
  const providerType = providerRecord.type as ProviderType;
  if (providerType === 'RemixRunner') return runnerProviderModels(providerRecord.models);
  const settings = parseProviderModelSettings(providerRecord.modelSettings);
  const baseModels = (PROVIDER_MODELS_MAP[providerType] || [])
    .filter((model) => isProviderModelEnabled(providerType, model.id, settings))
    .map((model) => {
      const deploymentId = settings[model.id]?.deploymentId?.trim();
      if (deploymentId && deploymentId !== model.modelId) {
        return { ...model, modelId: deploymentId };
      }
      return model;
    });
  const customAliases = Array.isArray(providerRecord.models) ? providerRecord.models : [];
  const customModels = resolveCustomModels(providerType, customAliases).filter((model) =>
    isProviderModelEnabled(providerType, model.id, settings, { isCustom: true })
  );
  return [...baseModels, ...customModels];
}

/**
 * Pick a value the selected model actually accepts.
 *
 * A project carries one `aspectRatio` / `quality` / `background` across model
 * switches, but the option enums differ wildly between models: OpenAI's GPT
 * Image entries spell sizes in pixels (`1024x1536`) where RunningHub's spell
 * the same framing as a ratio (`2:3`), and quality is `1K`/`2K`/`4K` on one
 * provider and `low`/`medium`/`high` on the next. A value the model's API does
 * not know gets the job rejected — RunningHub answers a pixel size with
 * `error 1007: the 'size' parameter only supports 'auto' or ... ratios` — so a
 * stored value is resolved against the model's own list before it is sent.
 *
 * Returns `value` unchanged when the model publishes no enum (custom models)
 * or already allows it, and otherwise the first allowed value.
 */
export function resolveSupportedOption(value: string | undefined, allowed?: string[]): string | undefined {
  if (!allowed || allowed.length === 0) return value;
  if (!value) return allowed[0];
  if (allowed.includes(value)) return value;
  return allowed.find((option) => option.toLowerCase() === value.toLowerCase()) || allowed[0];
}

/** `3:2` and `1536x1024` both parse to 1.5; `auto` (and anything else) to undefined. */
function parseAspectValue(value: string): number | undefined {
  const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*[:x*×]\s*(\d+(?:\.\d+)?)$/i);
  if (!match) return undefined;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!width || !height) return undefined;
  return width / height;
}

/**
 * `resolveSupportedOption` for aspect ratios, which keeps the framing when two
 * models spell sizes differently: an unsupported `1024x1536` resolves to the
 * allowed entry closest in shape (`2:3`) rather than to whatever heads the list.
 */
export function resolveSupportedAspectRatio(value: string | undefined, allowed?: string[]): string | undefined {
  if (!allowed || allowed.length === 0) return value;
  if (!value || allowed.includes(value)) return value || allowed[0];

  const caseMatch = allowed.find((option) => option.toLowerCase() === value.toLowerCase());
  if (caseMatch) return caseMatch;

  const target = parseAspectValue(value);
  if (target === undefined) return allowed[0];

  let closest: string | undefined;
  let closestDistance = Infinity;
  for (const option of allowed) {
    const candidate = parseAspectValue(option); // skips `auto` and other non-shapes
    if (candidate === undefined) continue;
    const distance = Math.abs(Math.log(candidate / target));
    if (distance < closestDistance) {
      closestDistance = distance;
      closest = option;
    }
  }
  return closest || allowed[0];
}

/** A library item a job was drafted from. */
export interface SourceLibraryItem {
  libraryId: string;
  itemId: string;
}

export interface Job {
  id: string;
  prompt: string;
  imageContexts?: string[];
  /** A small copy of each image reference, in the same order; null for one without. Filled in by the job lists, never stored. */
  imageContextThumbnails?: (string | null)[];
  videoContexts?: string[];
  audioContexts?: string[];
  status: 'draft' | 'pending' | 'processing' | 'completed' | 'failed';
  imageUrl?: string;
  thumbnailUrl?: string;
  optimizedUrl?: string;
  resultText?: string; // Text generation output
  size?: number;
  optimizedSize?: number;
  thumbnailSize?: number;
  error?: string;
  createdAt?: number;
  updatedAt?: number;
  providerId?: string;
  modelConfigId?: string;
  aspectRatio?: string;
  quality?: string;
  background?: string;
  format?: 'png' | 'jpeg' | 'webp' | 'mp4' | 'wav' | 'mp3' | 'm4a' | 'aac' | 'ogg' | 'webm';
  taskId?: string; // For long-running remote tasks (e.g. RunningHub)
  filename?: string; // Custom filename for S3 storage (ProjectPrefix_Tags_Title_shortuuid)
  /** The tags of the library items this job was drafted from, which its album items start with. */
  tags?: string[];
  /** The library items this job was drafted from, which its album items keep. */
  sourceItems?: SourceLibraryItem[];
  // Video generation
  duration?: number; // seconds
  resolution?: string; // e.g. '720p', '1080p', '4k'
  sound?: 'on' | 'off';
  /** For a start and end frame model: which of the two a single image is. */
  singleFrame?: 'start' | 'end';
  steps?: number;
  guidance?: number;
  workflowSnapshot?: WorkflowItem[];
  /** ComfyUI projects only: the input values this job submits. */
  comfyInputs?: ComfyJobInput[];
  /** Civitai projects only: the model, resources and parameters this job runs with. */
  civitaiParams?: CivitaiGenerationConfig;
  /** Remix Runner jobs only: the LoRAs this job uses. */
  loras?: JobLora[];
}

/**
 * The generation settings that can be pushed back onto a project ("reuse").
 * Sourced from the job that produced a result, so it can be resolved from a
 * queue/completed job or from the album item that job left behind.
 */
export type JobConfiguration = Pick<
  Job,
  'workflowSnapshot' | 'providerId' | 'modelConfigId' | 'aspectRatio' | 'quality' | 'background' | 'format' | 'duration' | 'resolution' | 'sound' | 'singleFrame' | 'civitaiParams'
> & {
  /**
   * True when no snapshot was stored and the workflow was rebuilt from the
   * result's own prompt and references — it reproduces that single result
   * instead of the recipe that varied it.
   */
  workflowReconstructed?: boolean;
};

export interface AlbumItemRunner {
  name: string;
  seed?: number;
  loras?: JobLora[];
}

export interface AlbumItem {
  id: string;
  jobId: string;
  prompt: string;
  textContent?: string; // Text generation output
  imageContexts?: string[];
  videoContexts?: string[];
  audioContexts?: string[];
  tags?: string[];
  /** The library items the job that made this was drafted from. */
  sourceItems?: SourceLibraryItem[];
  imageUrl: string; // S3 key (presigned on read) — for video projects this is the .mp4 key
  thumbnailUrl?: string; // S3 key
  optimizedUrl?: string; // S3 key
  providerId?: string;
  modelConfigId?: string;
  aspectRatio?: string;
  quality?: string;
  background?: string;
  format?: 'png' | 'jpeg' | 'webp' | 'mp4' | 'wav' | 'mp3' | 'm4a' | 'aac' | 'ogg' | 'webm';
  size?: number; // Size in bytes
  optimizedSize?: number; // Size in bytes
  thumbnailSize?: number; // Size in bytes
  /** Of the image in `imageUrl`, in pixels. Unset until it is known. */
  width?: number;
  height?: number;
  createdAt: number;
  // Video-specific
  duration?: number; // seconds
  resolution?: string; // e.g. '720p', '1080p'
  /** Civitai projects: what the result was generated with, kept with it so it outlives its job. */
  civitaiParams?: CivitaiGenerationConfig;
  /**
   * When the full-size original was deleted. `imageUrl` then holds the
   * optimized copy, and `optimizedUrl` is empty.
   */
  rawPurgedAt?: number;
  /** The Remix Runner that made this, and the seed it used. */
  runner?: AlbumItemRunner;
  /** Optional Ultra HDR gain map state for this album image. */
  hdr?: AlbumItemHdrInfo;
}

export type UltraHdrBuiltInPresetId =
  | 'soft_hdr'
  | 'cinema_natural'
  | 'cinema_dramatic'
  | 'cinema_portrait'
  | 'high_impact'
  | 'mono';

/** A built-in preset id, the id of one of the user's own presets, or 'custom'. */
export type UltraHdrPresetId = UltraHdrBuiltInPresetId | 'custom' | (string & {});

/** How the gain map lifts highlights. A preset is a named look. */
export interface UltraHdrLook {
  stops: number;
  knee: number;
  curve: number;
  sat: number;
}

/** How the gain map is stored: JPEG quality, and how many times smaller than the image per side. */
export interface UltraHdrEncoding {
  gainMapQuality: number;
  gainMapScale: number;
}

export interface UltraHdrParams extends UltraHdrLook, UltraHdrEncoding {
  preset?: UltraHdrPresetId;
}

/** A preset the user saved: a name and a look. */
export interface UltraHdrCustomPreset extends UltraHdrLook {
  id: string;
  name: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface UltraHdrGainMapMetadata {
  maxContentBoost: number;
  minContentBoost: number;
  hdrCapacityMax: number;
  channels: 1 | 3;
}

export interface AlbumItemHdrInfo {
  id: string;
  albumItemId: string;
  preset?: UltraHdrPresetId;
  stops: number;
  knee: number;
  curve: number;
  sat: number;
  gainMapQuality: number;
  gainMapScale: number;
  paramsHash: string;
  status: 'pending' | 'processing' | 'ready' | 'stale' | 'failed';
  gainMapUrl?: string;
  optGainMapUrl?: string;
  gainMapSize?: number;
  optGainMapSize?: number;
  gainMapMetadata?: UltraHdrGainMapMetadata;
  generatedHash?: string;
  error?: string;
  generatedAt?: number;
  updatedAt?: number;
}

export interface TrashItem extends AlbumItem {
  projectId: string;
  /** The project's current name, or its name when the item was deleted if the project is gone. */
  projectName: string;
  deletedAt: number;
  /** False once the project itself was deleted; the item can then only be deleted. */
  projectExists?: boolean;
  /** True while the item's project is in the recycle bin too; the item goes back once the project is restored. */
  projectInTrash?: boolean;
  /** Where the item was deleted from. For 'library', the project fields hold the library's id and name. */
  source?: 'project' | 'library';
  /** Library items: the kind of library the item came from. */
  libraryType?: LibraryType;
  /** Library items: the item's own title. */
  title?: string;
  /** Bytes of the Ultra HDR gain maps kept with the item until it is deleted for good. */
  hdrSize?: number;
}

/** A project waiting in the recycle bin, with everything it holds. */
export interface TrashedProject {
  id: string;
  name: string;
  type?: ProjectType;
  status?: ProjectStatus;
  /** Output format; tells a ComfyUI project's images from its videos. */
  format?: string;
  createdAt: number;
  deletedAt: number;
  albumCount: number;
  jobCount: number;
  /** Album items of this project that were already in the bin when it was deleted. */
  trashItemCount: number;
  /** Bytes the project holds: album, its items in the bin, exports and Ultra HDR gain maps. */
  totalSize: number;
  /** The project's newest album item. */
  cover?: { thumbnailUrl?: string; optimizedUrl?: string; imageUrl?: string };
  /** Civitai projects: whether they make images or videos. */
  mediaType?: 'image' | 'video';
}

import { MODEL_DOCS_MAP } from './lib/model-docs';

export type ProjectAssetStatus = 'in_use' | 'unused';
export type ProjectAssetSource = 'workflow' | 'album' | 'jobs' | 'trash';
export type ProjectAssetSort = 'size' | 'newest' | 'oldest' | 'name' | 'name-desc';
export type ProjectAssetKind = 'image' | 'video' | 'audio' | 'other';
export type ProjectAssetVariantRole = 'original' | 'optimized' | 'thumbnail' | 'hdr_gainmap' | 'other';

export interface ProjectAssetVariant {
  key: string;
  role: ProjectAssetVariantRole;
  size: number;
}

export interface ProjectAssetEntry {
  id: string;
  status: ProjectAssetStatus;
  sources: ProjectAssetSource[];
  refCounts: Record<ProjectAssetSource, number>;
  kind: ProjectAssetKind;
  name: string;
  primaryKey: string;
  previewKey: string;
  previewUrl?: string;
  primaryUrl?: string;
  variantKeys: ProjectAssetVariant[];
  totalSize: number;
  lastModified?: number;
  external?: boolean;
  links?: {
    albumItemId?: string;
    workflowItemId?: string;
    trashItemId?: string;
  };
}

export interface ProjectAssetsSummary {
  totalAssets: number;
  inUseCount: number;
  unusedCount: number;
  totalBytes: number;
  inUseBytes: number;
  unusedBytes: number;
  bySourceBytes: {
    album: number;
    workflowAndJobs: number;
    trash: number;
    hdr: number;
  };
}

export interface ProjectAssetsResponse {
  summary: ProjectAssetsSummary;
  items: ProjectAssetEntry[];
  total: number;
  page: number;
  pages: number;
  scannedAt: number;
}

export type ProjectNoteSource = 'manual' | 'assistant' | 'mcp';

export interface ProjectNote {
  id: string;
  projectId: string;
  title?: string;
  content: string;
  pinned: boolean;
  source: ProjectNoteSource;
  updatedBySource?: ProjectNoteSource;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectGroupCover {
  projectId: string;
  name: string;
  type: ProjectType;
  mediaType?: CivitaiMediaType;
  coverUrl?: string | null;
}

export interface ProjectGroup {
  id: string;
  name: string;
  description?: string;
  projectCount: number;
  activeProjectCount: number;
  archivedProjectCount: number;
  typeCounts: Partial<Record<ProjectType, number>>;
  totalSize: number;
  covers: ProjectGroupCover[];
  projectIds?: string[];
  createdAt: number;
  updatedAt: number;
}

export interface Project {
  id: string;
  name: string;
  description?: string;
  groupId?: string | null;
  group?: { id: string; name: string } | null;
  type?: ProjectType; // 'image' (default), 'text', 'video', or 'audio'
  status?: ProjectStatus; // 'active' (default) or 'archived'
  createdAt: number;
  workflow: WorkflowItem[];
  jobs: Job[];
  album: AlbumItem[];
  jobCount?: number;
  albumCount?: number;
  providerId?: string;
  aspectRatio?: string;
  quality?: string;
  background?: string;
  format?: 'png' | 'jpeg' | 'webp' | 'mp4' | 'wav' | 'mp3' | 'm4a' | 'aac' | 'ogg' | 'webm';
  shuffle?: boolean;
  modelConfigId?: string;
  prefix?: string; // Project prefix for file naming
  totalSize?: number;
  noteCount?: number;
  // Text generation settings
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
  // Video generation settings
  duration?: number; // seconds
  resolution?: string; // '720p', '1080p', '4k'
  sound?: 'on' | 'off';
  /** For a start and end frame model: which of the two a single image is. */
  singleFrame?: 'start' | 'end';
  steps?: number;
  guidance?: number;
  lastQueueCount?: number;
  // Workflow view preference: undefined/true shows disabled items, false hides them.
  showDisabledItems?: boolean;
  // ComfyUI projects: the instance address (it changes whenever a rented
  // instance restarts, so it lives on the project rather than a provider) and
  // the API-format workflow whose inputs the project's items feed.
  comfyUrl?: string;
  comfyWorkflow?: ComfyWorkflow;
  /**
   * Optional access password for an instance protected by ComfyUI-Login: the
   * login password, or the API token it prints at startup. Stored as given.
   */
  comfyPassword?: string;
  /** Ultra HDR workflow auto-generation settings (image projects). */
  hdrEnabled?: boolean;
  hdrDefaultParams?: UltraHdrParams;
  /** The user closed this project's album to AI agents; the project itself stays open to them. */
  albumAgentBlocked?: boolean;
  /** The user closed the whole project to AI agents. */
  agentBlocked?: boolean;
  // Civitai projects: the checkpoint, resources and parameters drafted jobs
  // run with. The API token lives on the Civitai provider (`providerId`).
  civitaiConfig?: CivitaiGenerationConfig;
}

export type ProviderType = 'GoogleAI' | 'VertexAI' | 'RunningHub' | 'KlingAI' | 'OpenAI' | 'Grok' | 'Claude' | 'BytePlus' | 'Replicate' | 'BlackForestLabs' | 'Alibabacloud' | 'Kimi' | 'MiniMax' | 'Civitai' | 'APIMart' | 'AzureFoundry' | 'OpenRouter' | 'RemixRunner';

export interface ProviderModelOverride {
  enabled: boolean;
  /** Custom deployment ID (e.g. Azure Foundry deployment name for this model). */
  deploymentId?: string;
}

/** Per-model activation and deployment overrides stored on a Provider, keyed by ModelConfig.id. */
export type ProviderModelSettings = Record<string, ProviderModelOverride>;

/**
 * A custom model variant that inherits all options from a built-in base model
 * but uses its own model name and model ID for API calls.
 */
export interface CustomModelAlias {
  customName: string;    // display name for this variant
  customModelId: string; // the actual API model ID to send in requests
  baseModelId: string;   // references ModelConfig.id in PROVIDER_MODELS_MAP (for inheriting options)
}

export interface ProviderUsageSummary {
  projectCount: number;
  activeJobCount: number;
}

export interface Provider {
  id: string;
  name: string;
  type: ProviderType;
  apiUrl?: string;
  concurrency: number;
  hasKey: boolean; // raw apiKey is never sent to the client
  hasSecret?: boolean;
  createdAt: number;
  models: ModelConfig[];
  customModels?: CustomModelAlias[];
  modelSettings?: ProviderModelSettings;
  usage?: ProviderUsageSummary;
}

export type RunnerStage = 'inputs' | 'text' | 'references' | 'denoise' | 'decode' | 'upload';

/** What a Remix Runner job is doing: waiting its turn, waiting for a suitable runner, or running. */
export interface RunnerJobStatus {
  jobId: string;
  state: 'queued' | 'waiting_for_runner' | 'running';
  /** waiting_for_runner: when the job gives up. */
  deadlineAt?: number;
  runnerName?: string;
  stage?: RunnerStage;
  step?: number;
  total?: number;
}

export type RunnerState = 'idle' | 'busy' | 'paused' | 'paused_failures' | 'update_needed' | 'expired' | 'disabled' | 'offline';

/** One of the user's machines, as the Runners page shows it. */
/** A model a runner offers, and what it supports. */
export interface RunnerModel {
  key: string;
  name: string;
  aspectRatios: string[];
  qualities: string[];
  resolutions: string[];
  /** Reference files it accepts, by type. */
  inputs: Partial<Record<ModelInputType, number>>;
  /** Set when it enlarges a file; its sizes are then scales such as `4x`. */
  task?: 'upscale';
  /** The names of the LoRAs it has for this model. Unset when the model takes none. */
  loras?: string[];
}

export interface RunnerInfo {
  id: string;
  name: string;
  clientId: string;
  state: RunnerState;
  online: boolean;
  version?: string;
  hardware?: { platform: string; device: string; memoryGb: number };
  models: RunnerModel[];
  currentJobs: (RunnerJobStatus & { projectId: string; projectName: string })[];
  lastError?: string;
  lastSeenAt?: number;
  /** When its access ends. Unset for a runner that may work until it is removed. */
  expiresAt?: number;
  createdAt: number;
}

export interface RunnerOverview {
  runners: RunnerInfo[];
  maxRunners: number;
  minVersion: string;
  waitMinutes: number;
  waitingJobs: number;
}

/** Server-wide runner settings, changed by the admin. */
export interface RunnerServerSettings {
  heartbeatSeconds: number;
  leaseSeconds: number;
  claimWaitSeconds: number;
  maxRunnersPerUser: number;
  maxWaitingJobsPerUser: number;
  minRunnerVersion: string;
}

export type QueueMonitorView = 'projects' | 'providers';
export type QueueMonitorJobQueueState = 'queued' | 'waiting' | 'running' | 'detached' | 'failed';

export interface QueueMonitorJob {
  id: string;
  projectId: string;
  projectName: string;
  projectType: ProjectType;
  providerId?: string;
  providerName?: string;
  providerType?: ProviderType;
  modelConfigId?: string;
  modelName?: string;
  prompt: string;
  status: 'pending' | 'processing' | 'failed';
  queueState: QueueMonitorJobQueueState;
  createdAt: number;
  taskId?: string;
  /** Remix Runner jobs: where the job is in the runner queue. */
  runner?: RunnerJobStatus;
  error?: string;
  // Generation options
  aspectRatio?: string;
  quality?: string;
  format?: string;
  duration?: number;
  resolution?: string;
  sound?: string;
}

/** Jobs on one page of a project's or provider's list in the queue monitor. */
export const QUEUE_MONITOR_PAGE_SIZE = 25;

/** One page of those jobs: running and waiting ones first, then failed ones, newest first. */
export interface QueueMonitorJobPage {
  items: QueueMonitorJob[];
  total: number;
  page: number;
  pages: number;
}

export interface QueueMonitorProject {
  id: string;
  name: string;
  type: ProjectType;
  status: ProjectStatus;
  providerId?: string;
  providerName?: string;
  pendingJobs: number;
  processingJobs: number;
  failedJobs: number;
  queuedJobs: number;
  waitingJobs: number;
  runningJobs: number;
  detachedJobs: number;
  latestJobAt?: number;
  /** The first page of its jobs. */
  jobs: QueueMonitorJob[];
}

export interface QueueMonitorProvider {
  id: string;
  name: string;
  type: ProviderType;
  concurrency: number;
  activeSlots: number;
  availableSlots: number;
  pendingJobs: number;
  processingJobs: number;
  failedJobs: number;
  queuedJobs: number;
  waitingJobs: number;
  runningJobs: number;
  detachedJobs: number;
  /** The first page of its jobs. */
  jobs: QueueMonitorJob[];
}

export interface QueueMonitorStatus {
  view: QueueMonitorView;
  updatedAt: number;
  totals: {
    projects: number;
    providers: number;
    pendingJobs: number;
    processingJobs: number;
    failedJobs: number;
    queuedJobs: number;
    waitingJobs: number;
    runningJobs: number;
    detachedJobs: number;
    activeSlots: number;
    concurrency: number;
  };
  projects?: QueueMonitorProject[];
  providers?: QueueMonitorProvider[];
}

export type UserRole = 'admin' | 'user';
export type UserStatus = 'active' | 'disabled';

export interface UserReference {
  id: string;
  email: string;
}

export interface User {
  id: string;
  email: string;
  role: UserRole;
  status: UserStatus;
  createdBy?: UserReference | null;
  hasPassword?: boolean;
  twoFactorEnabled?: boolean;
  createdAt: number;
  updatedAt?: number;
  lastLoginAt?: number;
  storageLimit?: number;
}

export interface PasskeySummary {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt?: number;
  transports?: string[];
}

export interface SecuritySettings {
  twoFactorEnabled: boolean;
  pendingTwoFactorSetup: boolean;
  passkeys: PasskeySummary[];
}

export interface UserSummary extends User {
  projectCount: number;
  libraryCount: number;
  providerCount: number;
  usedStorage: number;
}

export interface UserStorageBreakdown {
  projects: number;
  libraries: number;
  exports: number;
  trash: number;
}

export interface UserDetail extends UserSummary {
  exportCount: number;
  storageBreakdown: UserStorageBreakdown;
  inviteCode?: InviteCode | null;
}

export interface InviteCode {
  id: string;
  code: string;
  note?: string | null;
  membershipTier: StorageTierKey;
  maxUses: number;
  usedCount: number;
  lastUsedAt?: number;
  lastUsedByEmail?: string | null;
  createdAt: number;
  usedAt?: number;
  expiresAt?: number;
  createdBy: UserReference;
  usedBy?: UserReference | null;
  usedByEmail?: string | null;
}

export interface ExportTask {
  id: string;
  projectId?: string;
  projectName: string;
  /** 'project-bundle' archives carry a whole project and can be re-imported. */
  sourceType?: 'project' | 'library' | 'project-bundle';
  libraryId?: string;
  packageName?: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  current: number;
  total: number;
  size?: number;
  downloadUrl?: string;
  exportVersion?: 'raw' | 'optimized';
  includeUltraHdr?: boolean;
  maxDimension?: number;
  watermarked?: boolean;
  watermarkedCount?: number;
  skippedWatermarkCount?: number;
  error?: string;
  createdAt: number;
}

/** A project bundle, uploaded or picked from a connected drive, being unpacked into a new project. */
export interface ProjectImportTask {
  id: string;
  fileName?: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  /** Set once the import has created its project. */
  projectId?: string;
  projectName?: string;
  /** Media files unpacked so far, out of `total`. */
  current: number;
  total: number;
  /** Size of the archive in bytes. */
  size?: number;
  /** Set when the bundle comes from a connected drive instead of an upload. */
  driveFileId?: string;
  /** Provider id of that drive, while it is still connected. */
  driveProvider?: string;
  /** Bytes fetched from the drive so far, out of `size`. */
  bytesDownloaded?: number;
  error?: string;
  createdAt: number;
}

export interface DeliveryStatus {
  id: string;
  exportTaskId: string;
  destination: 'drive' | 'gumroad';
  productId?: string;
  /** Which connected drive a 'drive' release targets. */
  driveConnectionId?: string;
  /** Provider id of that drive, e.g. 'google-drive'. */
  driveProvider?: string;
  driveName?: string;
  /** A Gumroad release that adds the export to a product that already existed. */
  attachToExisting?: boolean;
  phase?: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  bytesTransferred: number;
  totalBytes?: number;
  externalId?: string;
  externalUrl?: string;
  error?: string;
  createdAt: number;
}

export interface StorageSubCategory {
  id: string;
  name: string;
  size: number;
}

export interface StorageCategory {
  id: string;
  name: string;
  size: number;
  subCategories?: StorageSubCategory[];
}

export interface ProjectStorageStats {
  id: string;
  name: string;
  total: number;
  album: number;
  drafts: number;
  workflow: number;
  orphans: number;
}

export interface StorageAnalysis {
  totalSize: number;
  limit: number;
  categories: StorageCategory[];
  projects: ProjectStorageStats[];
}

export interface AppData {
  libraries: Library[];
  projects: Project[];
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  pages: number;
}

export interface AspectRatioCount {
  ratio: string;
  count: number;
}

export interface AlbumTagCount {
  tag: string;
  count: number;
}

/** How a multi-tag album filter combines its tags. */
export type AlbumTagMatch = 'all' | 'any';

/** Ordering for album item listings. The `name-*` values sort on the prompt. */
export type AlbumItemSort = 'newest' | 'oldest' | 'name-asc' | 'name-desc';

export interface AlbumPageResult extends PaginatedResult<AlbumItem> {
  totalSize: number;
  aspectRatioCounts: AspectRatioCount[];
  /** Every tag used in the project's album, with how many items carry it. */
  tagCounts: AlbumTagCount[];
}

declare global {
  interface Window {
    aistudio?: {
      hasSelectedApiKey?: () => Promise<boolean>;
      openSelectKey?: () => Promise<void>;
    };
  }
}
