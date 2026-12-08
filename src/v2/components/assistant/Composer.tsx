import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { useTranslation } from 'react-i18next';
import { fetchAssistantSkills, fetchLibraries, fetchProjects, transcribeAssistantAudio } from '../../../api';
import {
  cx,
  Icon,
  IconButton,
  InputChip,
  LoadingIndicator,
  MenuButton,
  MenuDivider,
  MenuGroup,
  MenuItem,
  Text,
  useWindowSizeClass,
} from '../../../m3';
import { getEnabledTextModelsForProvider, type Provider } from '../../../types';
import { SuggestionList } from '../../ui/SuggestionList';
import { ProviderLogo } from '../ProviderLogo';
import { useToast } from '../../ui/useToast';
import { errorText } from '../../lib/errors';
import { ContextUsage, type ConversationUsage } from './ContextUsage';
import { ToolsPicker, useToolChoice } from './ToolsPicker';
import { asImageFile, imagesFromDataTransfer, mayCarryImage } from './clipboardImages';

export type BoundContextType = 'project' | 'library' | 'campaign' | 'post';

export type BoundContext = {
  id: string;
  name: string;
  type: BoundContextType;
  subType?: string;
};

export interface ComposerHandle {
  addBoundContext: (context: BoundContext) => void;
  insertText: (text: string) => void;
  focus: () => void;
}

export const BOUND_CONTEXT_ICONS: Record<BoundContextType, string> = {
  project: 'auto_awesome',
  library: 'folder_open',
  campaign: 'campaign',
  post: 'description',
};

export type AttachedImage = {
  id: string;
  preview: string;
  base64: string;
};

type SkillOption = {
  id: string;
  title: string;
  content: string;
  tags?: string[];
  isCommand?: boolean;
  commandIcon?: string;
  commandHint?: string;
};

export interface ComposerProps {
  initialInputText?: string;
  initialBoundContexts?: BoundContext[];
  initialAttachedImages?: AttachedImage[];
  contextUsageTokens?: number | null;
  /** Token totals of the conversation, shown in the usage dialog. */
  usage?: ConversationUsage | null;
  /** The open conversation, for the usage dialog's breakdown. */
  conversationId?: string | null;
  selectedProviderId: string;
  setSelectedProviderId: (id: string) => void;
  selectedModelId: string;
  setSelectedModelId: (id: string) => void;
  providers: Provider[];
  isSending: boolean;
  isStopping?: boolean;
  multiAgentMode?: boolean;
  onToggleMultiAgentMode?: (enabled: boolean) => void;
  webSearchMode?: boolean;
  onToggleWebSearchMode?: (enabled: boolean) => void;
  /** Permission mode: Auto runs write actions without asking. */
  autoMode?: boolean;
  /** Shows the mode picker next to the model chip. */
  onChangeAutoMode?: (enabled: boolean) => void;
  onSend: (text: string, boundContexts: BoundContext[], attachedImages: AttachedImage[]) => void;
  onStop?: () => void;
  placeholder?: string;
  composerRef?: Ref<ComposerHandle>;
  /** Shown inside the box above the toolbar, e.g. the assistant's open questions. */
  header?: ReactNode;
}

const MAX_IMAGES = 5;
const MAX_COMPRESS_DIM = 1024;
const COMPRESS_QUALITY = 0.7;
const MAX_RECORDING_MS = 5 * 60 * 1000;
const MOBILE_INPUT_QUERY = '(max-width: 767px), (pointer: coarse)';

function summarizeSkillTitle(title: string | undefined, content: string) {
  if (title?.trim()) return title.trim();
  const firstLine = content.split('\n').map((line) => line.trim()).find(Boolean) || '';
  return firstLine.length > 48 ? `${firstLine.slice(0, 45)}...` : firstLine;
}

function summarizeSkillContent(content: string) {
  const normalized = content.replace(/\s+/g, ' ').trim();
  return normalized.length > 72 ? `${normalized.slice(0, 69)}...` : normalized;
}

function getSkillTriggerMatch(textBeforeCursor: string) {
  const match = textBeforeCursor.match(/(^|\s)\/([^\n/]*)$/);
  if (!match) return null;
  const query = match[2] || '';
  // Once a slash command like `/agents ` or `/search ` is followed by whitespace,
  // the user is typing the command's arguments rather than searching the slash menu.
  if (/^(?:agents|search)\s/i.test(query)) return null;
  return { query, start: textBeforeCursor.length - query.length - 1 };
}

async function compressImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const { width, height } = img;
      let w = width;
      let h = height;
      if (Math.max(width, height) > MAX_COMPRESS_DIM) {
        if (width >= height) {
          w = MAX_COMPRESS_DIM;
          h = Math.round((height / width) * MAX_COMPRESS_DIM);
        } else {
          h = MAX_COMPRESS_DIM;
          w = Math.round((width / height) * MAX_COMPRESS_DIM);
        }
      }
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        reject(new Error('Canvas not available'));
        return;
      }
      ctx.drawImage(img, 0, 0, w, h);
      resolve(canvas.toDataURL('image/jpeg', COMPRESS_QUALITY));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Image load failed'));
    };
    img.src = url;
  });
}

/**
 * The assistant message composer: model picker, `@` resources, `/` preset prompts, images
 * (pick, paste, drop), voice input through Gemini transcription, and send / stop.
 */
export function Composer({
  initialInputText = '',
  initialBoundContexts = [],
  initialAttachedImages = [],
  contextUsageTokens = 0,
  usage,
  conversationId,
  selectedProviderId,
  setSelectedProviderId,
  selectedModelId,
  setSelectedModelId,
  providers,
  isSending,
  isStopping = false,
  multiAgentMode = false,
  onToggleMultiAgentMode,
  webSearchMode = false,
  onToggleWebSearchMode,
  autoMode = false,
  onChangeAutoMode,
  onSend,
  onStop,
  placeholder,
  composerRef,
  header,
}: ComposerProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const [inputText, setInputText] = useState(initialInputText);
  const [boundContexts, setBoundContexts] = useState<BoundContext[]>(initialBoundContexts);
  const [attachedImages, setAttachedImages] = useState<AttachedImage[]>(initialAttachedImages);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const [isDraggingOver, setIsDraggingOver] = useState(false);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recordingTimerRef = useRef<number | null>(null);
  const recordingStartRef = useRef(0);
  const sendAfterTranscribeRef = useRef(false);
  // Phones get icon-only chips and the tool picker as a bottom sheet.
  const compact = useWindowSizeClass() === 'compact';
  const toolChoice = useToolChoice();
  const [toolsOpen, setToolsOpen] = useState(false);
  const [optionsAnchor, setOptionsAnchor] = useState<HTMLElement | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [isTranscribing, setIsTranscribing] = useState(false);

  const [mentionSearch, setMentionSearch] = useState<string | null>(null);
  const [mentionOptions, setMentionOptions] = useState<BoundContext[]>([]);
  const [isSearchingMentions, setIsSearchingMentions] = useState(false);
  const [skillSearch, setSkillSearch] = useState<string | null>(null);
  const [skillOptions, setSkillOptions] = useState<SkillOption[]>([]);
  const [isSearchingSkills, setIsSearchingSkills] = useState(false);
  const [dismissedSkillTriggerStart, setDismissedSkillTriggerStart] = useState<number | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const activePicker = skillSearch !== null ? 'skill' : mentionSearch !== null ? 'resource' : null;
  const skillQueryLower = skillSearch !== null ? skillSearch.trim().toLowerCase() : null;
  const builtInCommands: SkillOption[] = skillQueryLower !== null
    ? [
        ...('agents'.startsWith(skillQueryLower)
          ? [{
              id: '__cmd_agents__',
              title: '/agents',
              content: '/agents ',
              isCommand: true,
              commandIcon: 'hub',
              commandHint: t('v2.assistant.multiAgent.commandHint', 'Run this task in multi-agent mode'),
            }]
          : []),
        ...('search'.startsWith(skillQueryLower)
          ? [{
              id: '__cmd_search__',
              title: '/search',
              content: '/search ',
              isCommand: true,
              commandIcon: 'public',
              commandHint: t('v2.assistant.webSearch.commandHint', 'Ground this reply with live Web Search'),
            }]
          : []),
      ]
    : [];
  const mergedSkillOptions = activePicker === 'skill' ? [...builtInCommands, ...skillOptions] : skillOptions;
  const activeOptions = activePicker === 'skill' ? mergedSkillOptions : mentionOptions;
  const isSearchingActivePicker = activePicker === 'skill' ? isSearchingSkills && mergedSkillOptions.length === 0 : isSearchingMentions;

  const selectedProvider = providers.find((p) => p.id === selectedProviderId);
  const selectedModel = selectedProvider ? getEnabledTextModelsForProvider(selectedProvider).find((m) => m.id === selectedModelId) : null;
  const selectedModelLabel = selectedModel?.name || t('assistant.selectModel', 'Select a model');

  const flushToolChoice = toolChoice.flush;
  const sendWithText = useCallback(
    (text: string) => {
      // A tool change still saving must reach the server before the message that should use it.
      const saving = flushToolChoice();
      if (saving) {
        const contexts = boundContexts;
        const images = attachedImages;
        void saving.then(() => onSend(text, contexts, images));
      } else {
        onSend(text, boundContexts, attachedImages);
      }
      setInputText('');
      setBoundContexts([]);
      setAttachedImages([]);
    },
    [onSend, boundContexts, attachedImages, flushToolChoice],
  );

  // Grow the textarea with its content up to the max height set in CSS.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [inputText]);

  useEffect(() => {
    if (mentionSearch === null) return;
    let active = true;
    setIsSearchingMentions(true);
    const timer = window.setTimeout(async () => {
      try {
        const [projectResult, libraryResult] = await Promise.all([
          fetchProjects(1, 10, mentionSearch, 'active'),
          fetchLibraries(1, 10, mentionSearch, false),
        ]);
        if (!active) return;
        const options: BoundContext[] = [
          ...projectResult.items.map((p) => ({ id: p.id, name: p.name, type: 'project' as const, subType: p.type })),
          ...libraryResult.items.map((l) => ({ id: l.id, name: l.name, type: 'library' as const, subType: l.type })),
        ];
        setMentionOptions(options);
        setSelectedIndex(0);
      } catch {
        if (active) setMentionOptions([]);
      } finally {
        if (active) setIsSearchingMentions(false);
      }
    }, 250);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [mentionSearch]);

  useEffect(() => {
    if (skillSearch === null) return;
    let active = true;
    setIsSearchingSkills(true);
    const timer = window.setTimeout(async () => {
      try {
        const result = await fetchAssistantSkills(1, 10, skillSearch || undefined);
        if (!active) return;
        setSkillOptions(
          result.items.map((item) => ({
            id: item.id,
            title: summarizeSkillTitle(item.title, item.content),
            content: item.content,
          })),
        );
        setSelectedIndex(0);
      } catch {
        if (active) setSkillOptions([]);
      } finally {
        if (active) setIsSearchingSkills(false);
      }
    }, 250);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [skillSearch]);

  useEffect(() => {
    if (dismissedSkillTriggerStart === null) return;
    if (inputText[dismissedSkillTriggerStart] === '/') return;
    setDismissedSkillTriggerStart(null);
  }, [dismissedSkillTriggerStart, inputText]);

  const closePickers = () => {
    setMentionSearch(null);
    setSkillSearch(null);
  };

  const processImageFiles = useCallback(
    async (files: File[]) => {
      const imageFiles = (await Promise.all(files.map(asImageFile))).filter((f): f is File => f !== null);
      if (imageFiles.length !== files.length) toast.error(t('assistant.invalidImageType'));
      if (imageFiles.length === 0) return;
      const remaining = MAX_IMAGES - attachedImages.length;
      if (remaining <= 0) {
        toast.success(t('assistant.maxImagesReached'));
        return;
      }
      const toAdd = imageFiles.slice(0, remaining);
      if (toAdd.length < imageFiles.length) toast.success(t('assistant.maxImagesReached'));
      const results: AttachedImage[] = [];
      for (const file of toAdd) {
        try {
          const compressed = await compressImage(file);
          results.push({ id: `img-${Date.now()}-${Math.random().toString(36).slice(2)}`, preview: compressed, base64: compressed });
        } catch {
          toast.error(t('assistant.imageTooLarge'));
        }
      }
      if (results.length > 0) setAttachedImages((prev) => [...prev, ...results]);
    },
    [attachedImages.length, toast, t],
  );

  const onFilePicked = (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    if (files.length > 0) void processImageFiles(files);
    e.target.value = '';
  };

  // Voice input goes through the selected Google AI provider; other providers hide the mic.
  const micProvider = selectedProvider?.type === 'GoogleAI' ? selectedProvider : null;

  const pickRecordingMimeType = () => {
    const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
    if (typeof MediaRecorder === 'undefined') return 'audio/webm';
    return candidates.find((type) => MediaRecorder.isTypeSupported?.(type)) ?? '';
  };
  const clearRecordingTimer = () => {
    if (recordingTimerRef.current !== null) {
      window.clearInterval(recordingTimerRef.current);
      recordingTimerRef.current = null;
    }
  };
  const stopRecordingTracks = () => mediaRecorderRef.current?.stream?.getTracks().forEach((track) => track.stop());

  const transcribeRecordedBlob = useCallback(
    async (blob: Blob, mimeType: string) => {
      const autoSend = sendAfterTranscribeRef.current;
      sendAfterTranscribeRef.current = false;
      if (!micProvider) return;
      if (blob.size === 0) {
        if (autoSend) toast.success(t('assistant.micNoSpeechDetected'));
        return;
      }
      setIsTranscribing(true);
      try {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        const { text } = await transcribeAssistantAudio({
          providerId: micProvider.id,
          audioBase64: btoa(binary),
          mimeType: mimeType.split(';')[0] || 'audio/webm',
        });
        const trimmed = text.trim();
        if (!trimmed) {
          toast.success(t('assistant.micNoSpeechDetected'));
          return;
        }
        const nextText = inputText ? `${inputText}${inputText.endsWith(' ') ? '' : ' '}${trimmed}` : trimmed;
        if (autoSend) sendWithText(nextText);
        else setInputText(nextText);
      } catch (err) {
        console.error('[transcribeRecordedBlob]', err);
        toast.error(errorText(err, t('assistant.micTranscribeFailed')));
      } finally {
        setIsTranscribing(false);
      }
    },
    [micProvider, inputText, sendWithText, toast, t],
  );

  // The recorder's onstop is bound once per recording; it reaches the latest transcriber here.
  const transcribeRef = useRef(transcribeRecordedBlob);
  useEffect(() => {
    transcribeRef.current = transcribeRecordedBlob;
  }, [transcribeRecordedBlob]);

  const startRecording = async () => {
    if (!micProvider) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      toast.error(t('assistant.micUnsupported'));
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = pickRecordingMimeType();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      audioChunksRef.current = [];
      mediaRecorderRef.current = recorder;
      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) audioChunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        clearRecordingTimer();
        stopRecordingTracks();
        setIsRecording(false);
        setRecordingSeconds(0);
        const chunkMime = recorder.mimeType || mimeType || 'audio/webm';
        const blob = new Blob(audioChunksRef.current, { type: chunkMime });
        audioChunksRef.current = [];
        mediaRecorderRef.current = null;
        void transcribeRef.current(blob, chunkMime);
      };
      recorder.onerror = () => {
        clearRecordingTimer();
        stopRecordingTracks();
        sendAfterTranscribeRef.current = false;
        setIsRecording(false);
        setRecordingSeconds(0);
        toast.error(t('assistant.micRecordFailed'));
      };
      recordingStartRef.current = Date.now();
      setRecordingSeconds(0);
      recorder.start();
      setIsRecording(true);
      recordingTimerRef.current = window.setInterval(() => {
        const elapsed = Date.now() - recordingStartRef.current;
        setRecordingSeconds(Math.floor(elapsed / 1000));
        if (elapsed >= MAX_RECORDING_MS && mediaRecorderRef.current?.state === 'recording') mediaRecorderRef.current.stop();
      }, 250);
    } catch (err) {
      console.error('[startRecording]', err);
      toast.error((err as Error)?.name === 'NotAllowedError' ? t('assistant.micPermissionDenied') : t('assistant.micRecordFailed'));
    }
  };

  const stopRecording = () => {
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state === 'recording') {
      recorder.stop();
    } else {
      clearRecordingTimer();
      stopRecordingTracks();
      sendAfterTranscribeRef.current = false;
      setIsRecording(false);
      setRecordingSeconds(0);
    }
  };

  const toggleRecording = () => {
    if (isTranscribing) return;
    if (isRecording) {
      sendAfterTranscribeRef.current = false;
      stopRecording();
    } else {
      void startRecording();
    }
  };

  const hasContent = inputText.trim().length > 0 || boundContexts.length > 0 || attachedImages.length > 0;
  const canSend = (hasContent || isRecording) && !isSending && !isTranscribing;

  const handleSendClick = () => {
    if (isTranscribing) return;
    if (isRecording) {
      sendAfterTranscribeRef.current = true;
      stopRecording();
      return;
    }
    sendWithText(inputText);
  };

  useEffect(
    () => () => {
      clearRecordingTimer();
      const recorder = mediaRecorderRef.current;
      if (recorder && recorder.state === 'recording') recorder.stop();
      stopRecordingTracks();
    },
    [],
  );

  const focusAt = (position: number) =>
    window.setTimeout(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(position, position);
    }, 0);

  useImperativeHandle(
    composerRef,
    () => ({
      addBoundContext: (context) => {
        setBoundContexts((current) => (current.some((c) => c.id === context.id && c.type === context.type) ? current : [...current, context]));
        textareaRef.current?.focus();
      },
      insertText: (text) => {
        setInputText((current) => {
          const next = current.trim() ? `${current}\n\n${text}` : text;
          focusAt(next.length);
          return next;
        });
      },
      focus: () => textareaRef.current?.focus(),
    }),
    [],
  );

  useEffect(() => {
    if (initialInputText || initialBoundContexts.length > 0 || initialAttachedImages.length > 0) {
      focusAt(initialInputText.length);
    }
  }, []);

  const selectResource = (option: BoundContext | undefined) => {
    if (!option) return;
    if (!boundContexts.find((c) => c.id === option.id)) setBoundContexts((current) => [...current, option]);
    const cursor = textareaRef.current?.selectionStart ?? inputText.length;
    const before = inputText.slice(0, cursor);
    const after = inputText.slice(cursor);
    const match = before.match(/@([a-zA-Z0-9_\-一-龥\s]*)$/);
    if (match) {
      const prefix = before.slice(0, before.length - match[0].length);
      const spacer = prefix.length > 0 && !prefix.endsWith(' ') && !after.startsWith(' ');
      setInputText(`${prefix}${spacer ? ' ' : ''}${after}`);
      focusAt(prefix.length + (spacer ? 1 : 0));
    }
    closePickers();
  };

  const openTriggerFromMenu = (trigger: '@' | '/') => {
    const el = textareaRef.current;
    const cursor = el?.selectionStart ?? inputText.length;
    const before = inputText.slice(0, cursor);
    const after = inputText.slice(cursor);
    const needsSpace = before.length > 0 && !/\s$/.test(before);
    const inserted = `${needsSpace ? ' ' : ''}${trigger}`;
    const next = `${before}${inserted}${after}`;
    setInputText(next);
    setDismissedSkillTriggerStart(null);
    if (trigger === '@') {
      setMentionSearch('');
      setSkillSearch(null);
    } else {
      setSkillSearch('');
      setMentionSearch(null);
    }
    focusAt(before.length + inserted.length);
  };

  const insertAgentsCommand = () => {
    setDismissedSkillTriggerStart(0);
    closePickers();
    if (/^\/agents(?:\s|$)/i.test(inputText.trimStart())) {
      focusAt(inputText.length);
      return;
    }
    const next = `/agents ${inputText}`;
    setInputText(next);
    focusAt(next.length);
  };

  const insertSearchCommand = () => {
    setDismissedSkillTriggerStart(0);
    closePickers();
    if (/^\/search(?:\s|$)/i.test(inputText.trimStart())) {
      focusAt(inputText.length);
      return;
    }
    const next = `/search ${inputText}`;
    setInputText(next);
    focusAt(next.length);
  };

  const selectSkill = (option: SkillOption | undefined) => {
    if (!option) return;
    const cursor = textareaRef.current?.selectionStart ?? inputText.length;
    const before = inputText.slice(0, cursor);
    const after = inputText.slice(cursor);
    const match = before.match(/\/([^\n/]*)$/);
    if (!match) return;
    const prefix = before.slice(0, before.length - match[0].length);
    setInputText(`${prefix}${option.content}${after}`);
    if (option.isCommand) {
      setDismissedSkillTriggerStart(prefix.length);
    }
    closePickers();
    focusAt(prefix.length + option.content.length);
  };

  const onInput = (e: ChangeEvent<HTMLTextAreaElement>) => {
    const next = e.target.value;
    const cursor = e.target.selectionStart ?? next.length;
    setInputText(next);
    const before = next.slice(0, cursor);
    const skillMatch = getSkillTriggerMatch(before);
    if (skillMatch && dismissedSkillTriggerStart !== skillMatch.start) {
      setSkillSearch(skillMatch.query);
      setMentionSearch(null);
      return;
    }
    if (skillMatch === null && dismissedSkillTriggerStart !== null) setDismissedSkillTriggerStart(null);
    const mentionMatch = before.match(/@([a-zA-Z0-9_\-一-龥\s]*)$/);
    if (mentionMatch && !mentionMatch[1].includes('\n')) {
      setMentionSearch(mentionMatch[1]);
      setSkillSearch(null);
      return;
    }
    closePickers();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === '/' && activePicker === 'skill') {
      closePickers();
      setDismissedSkillTriggerStart(null);
      return;
    }
    if (activePicker && activeOptions.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setSelectedIndex((i) => (i + 1) % activeOptions.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setSelectedIndex((i) => (i - 1 + activeOptions.length) % activeOptions.length);
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        if (activePicker === 'skill') selectSkill(mergedSkillOptions[selectedIndex]);
        else selectResource(mentionOptions[selectedIndex]);
        return;
      }
    }
    if ((mentionSearch !== null || skillSearch !== null) && event.key === 'Escape') {
      event.preventDefault();
      if (skillSearch !== null) {
        const cursor = textareaRef.current?.selectionStart ?? inputText.length;
        setDismissedSkillTriggerStart(getSkillTriggerMatch(inputText.slice(0, cursor))?.start ?? null);
      }
      closePickers();
      return;
    }
    const pickerIdle = activePicker === null || activeOptions.length === 0;
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && pickerIdle) {
      event.preventDefault();
      if (canSend) handleSendClick();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && pickerIdle && !window.matchMedia(MOBILE_INPUT_QUERY).matches) {
      event.preventDefault();
      if (canSend) handleSendClick();
    }
  };

  const pasteImages = async (data: DataTransfer) => {
    const images = await imagesFromDataTransfer(data);
    if (images.length > 0) await processImageFiles(images);
    else toast.error(t('assistant.invalidImageType'));
  };

  // Keyboard pastes and Android IME image inserts (Gboard's clipboard, image keyboards) both land
  // here; the latter may hand over files with no MIME type or an inline image instead of a file.
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!mayCarryImage(e.clipboardData)) return;
    e.preventDefault();
    void pasteImages(e.clipboardData);
  };

  // Some Android keyboards insert content through `beforeinput` with a DataTransfer and no paste
  // event. React's onBeforeInput is a synthetic event without `dataTransfer`, so listen natively.
  const pasteImagesRef = useRef(pasteImages);
  pasteImagesRef.current = pasteImages;
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const listener = (e: InputEvent) => {
      if (e.inputType !== 'insertFromPaste' && e.inputType !== 'insertFromDrop' && e.inputType !== 'insertReplacementText') return;
      if (!mayCarryImage(e.dataTransfer)) return;
      e.preventDefault();
      void pasteImagesRef.current(e.dataTransfer);
    };
    textarea.addEventListener('beforeinput', listener);
    return () => textarea.removeEventListener('beforeinput', listener);
  }, []);

  const onDragOver = (e: DragEvent) => {
    if (isSending) return;
    if (Array.from(e.dataTransfer.types).includes('Files')) {
      e.preventDefault();
      setIsDraggingOver(true);
    }
  };
  const onDragLeave = (e: DragEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node)) setIsDraggingOver(false);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setIsDraggingOver(false);
    if (!isSending) void processImageFiles(Array.from(e.dataTransfer.files));
  };

  const formatTime = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, '0')}`;

  const pickerOptions =
    activePicker === 'skill'
      ? mergedSkillOptions.map((o) => ({
          key: o.id,
          icon: o.isCommand ? (o.commandIcon ?? 'hub') : 'bolt',
          label: (
            <span className="flex items-center gap-2">
              <span className="truncate">{o.title || t('v2.assistant.untitledSkill')}</span>
            </span>
          ),
          supportingText: o.isCommand
            ? (o.commandHint ?? t('v2.assistant.multiAgent.commandHint', 'Run this task in multi-agent mode'))
            : summarizeSkillContent(o.content),
        }))
      : mentionOptions.map((o) => ({
          key: `${o.type}:${o.id}`,
          icon: BOUND_CONTEXT_ICONS[o.type],
          label: o.name,
          supportingText: <span className="capitalize">{`${o.type}${o.subType ? ` • ${o.subType}` : ''}`}</span>,
        }));

  const recordChip = (
    <button type="button" className="v2-record-chip m3-focus-ring" onClick={toggleRecording} disabled={isSending || isTranscribing} data-transcribing={isTranscribing ? '' : undefined}>
      {isTranscribing ? (
        <>
          <LoadingIndicator size={20} aria-hidden />
          <span>{t('assistant.micTranscribing')}</span>
        </>
      ) : (
        <>
          <span className="v2-record-dot" />
          <span className="tabular-nums">{formatTime(recordingSeconds)}</span>
          <Icon name="stop" size={18} />
        </>
      )}
    </button>
  );

  const addMenu = (
    <MenuButton
      placement="top-start"
      aria-label={t('v2.assistant.addMenu.label', 'Add to message')}
      trigger={(props) => (
        <IconButton
          {...props}
          icon="add"
          label={t('v2.assistant.addMenu.label', 'Add to message')}
          tooltip
          size="xs"
          disabled={isSending}
          badge={attachedImages.length > 0 ? <span className="v2-count-badge">{attachedImages.length}</span> : undefined}
        />
      )}
    >
      <MenuItem icon="add_photo_alternate" disabled={attachedImages.length >= MAX_IMAGES} onSelect={() => fileInputRef.current?.click()}>
        {t('assistant.attachImage', 'Attach image')}
      </MenuItem>
      <MenuItem icon="alternate_email" trailingText="@" onSelect={() => openTriggerFromMenu('@')}>
        {t('v2.assistant.addMenu.resource', 'Mention resource')}
      </MenuItem>
      <MenuItem icon="bolt" trailingText="/" onSelect={() => openTriggerFromMenu('/')}>
        {t('v2.assistant.addMenu.skill', 'Insert skill')}
      </MenuItem>
      <MenuDivider />
      <MenuItem icon="public" trailingText="/search" onSelect={insertSearchCommand}>
        {t('v2.assistant.addMenu.search', 'Search the web')}
      </MenuItem>
      <MenuItem icon="hub" trailingText="/agents" onSelect={insertAgentsCommand}>
        {t('v2.assistant.addMenu.multiAgent', 'Run with multi-agent mode')}
      </MenuItem>
    </MenuButton>
  );

  // Permission mode, web search, multi-agent and tools share one menu. Its chip is a quiet tune
  // icon by default and otherwise shows only what is switched away from the default.
  const activeModes = [
    autoMode && onChangeAutoMode ? { icon: 'bolt', label: t('v2.assistant.autoMode.auto', 'Auto') } : null,
    webSearchMode && onToggleWebSearchMode ? { icon: 'public', label: t('v2.assistant.options.webSearch', 'Web search') } : null,
    multiAgentMode && onToggleMultiAgentMode ? { icon: 'hub', label: t('v2.assistant.options.multiAgent', 'Multi-agent') } : null,
  ].filter((mode): mode is { icon: string; label: string } => mode !== null);
  const optionsActive = activeModes.length > 0 || toolChoice.partial;
  const optionsLabel = [
    t('v2.assistant.options.label', 'Chat options'),
    ...activeModes.map((mode) => mode.label),
    ...(toolChoice.partial ? [t('v2.assistant.tools.chipPartial', 'Tools: {{on}} of {{total}} on', { on: toolChoice.onCount, total: toolChoice.total })] : []),
  ].join(' · ');
  const optionsMenu = (
    <MenuButton
      placement="top-start"
      aria-label={t('v2.assistant.options.label', 'Chat options')}
      trigger={(props) => (
        <button
          {...props}
          ref={(el) => {
            props.ref(el);
            setOptionsAnchor(el);
          }}
          type="button"
          className="v2-composer__chip v2-options-chip m3-focus-ring"
          data-auto={autoMode && onChangeAutoMode ? '' : undefined}
          data-active={optionsActive ? '' : undefined}
          aria-label={optionsLabel}
          title={optionsLabel}
          disabled={isSending}
        >
          {!optionsActive && <Icon name="tune" size={18} />}
          {activeModes.map((mode) => (
            <span key={mode.icon} className="v2-options-chip__mode">
              <Icon name={mode.icon} size={16} />
              {/* The risky one is spelled out where there is room. */}
              {mode.icon === 'bolt' && !compact && <span>{mode.label}</span>}
            </span>
          ))}
          {toolChoice.partial && (
            <span className="v2-options-chip__mode">
              <Icon name="handyman" size={16} />
              <span className="tabular-nums">{compact ? toolChoice.onCount : `${toolChoice.onCount}/${toolChoice.total}`}</span>
            </span>
          )}
        </button>
      )}
    >
      {onChangeAutoMode && (
        <MenuGroup label={t('v2.assistant.autoMode.picker', 'Permission mode')}>
          <MenuItem
            icon="front_hand"
            type="radio"
            checked={!autoMode}
            supportingText={t('v2.assistant.autoMode.askDesc', 'Confirm each write action.')}
            onSelect={() => autoMode && onChangeAutoMode(false)}
          >
            {t('v2.assistant.autoMode.askLabel', 'Ask before writes')}
          </MenuItem>
          <MenuItem
            icon="bolt"
            type="radio"
            checked={autoMode}
            supportingText={t('v2.assistant.autoMode.autoDesc', 'Skip confirmations. Deletes still ask.')}
            onSelect={() => !autoMode && onChangeAutoMode(true)}
          >
            {t('v2.assistant.autoMode.auto', 'Auto')}
          </MenuItem>
        </MenuGroup>
      )}
      {onChangeAutoMode && <MenuDivider />}
      {onToggleWebSearchMode && (
        <MenuItem
          icon="public"
          type="checkbox"
          checked={webSearchMode}
          trailingIcon={webSearchMode ? 'check' : undefined}
          supportingText={t('v2.assistant.webSearch.toggleHint', 'Enable Web Search grounding')}
          keepOpen
          onSelect={() => onToggleWebSearchMode(!webSearchMode)}
        >
          {t('v2.assistant.options.webSearch', 'Web search')}
        </MenuItem>
      )}
      {onToggleMultiAgentMode && (
        <MenuItem
          icon="hub"
          type="checkbox"
          checked={multiAgentMode}
          trailingIcon={multiAgentMode ? 'check' : undefined}
          supportingText={t('v2.assistant.multiAgent.toggleHint', 'Enable multi-agent mode')}
          keepOpen
          onSelect={() => onToggleMultiAgentMode(!multiAgentMode)}
        >
          {t('v2.assistant.options.multiAgent', 'Multi-agent')}
        </MenuItem>
      )}
      <MenuItem
        icon="handyman"
        trailingText={toolChoice.total > 0 ? `${toolChoice.onCount}/${toolChoice.total}` : undefined}
        onSelect={() => setToolsOpen(true)}
      >
        {t('v2.assistant.tools.menuItem', 'Tools…')}
      </MenuItem>
    </MenuButton>
  );

  const modelMenu = (
    <MenuButton
      placement="top-end"
      aria-label={t('assistant.selectModel', 'Select a model')}
      trigger={(props) => (
        <button {...props} type="button" className="v2-composer__chip v2-composer__model m3-focus-ring" title={selectedModelLabel} disabled={isSending}>
          {selectedProvider ? <ProviderLogo type={selectedProvider.type} size={14} /> : <Icon name="smart_toy" size={16} />}
          <span className="truncate">{selectedModelLabel}</span>
          <Icon name="expand_more" size={16} />
        </button>
      )}
    >
      <MenuItem
        icon="block"
        onSelect={() => {
          setSelectedProviderId('');
          setSelectedModelId('');
        }}
        selected={!selectedProviderId}
      >
        {t('assistant.selectModel', 'Select a model')}
      </MenuItem>
      {providers.map((provider) => {
        const models = getEnabledTextModelsForProvider(provider);
        if (models.length === 0) return null;
        return [
          <MenuDivider key={`${provider.id}-divider`} />,
          <MenuGroup key={provider.id} label={provider.name}>
            {models.map((model) => (
              <MenuItem
                key={`${provider.id}::${model.id}`}
                icon={<ProviderLogo type={provider.type} size={16} />}
                type="radio"
                checked={provider.id === selectedProviderId && model.id === selectedModelId}
                onSelect={() => {
                  setSelectedProviderId(provider.id);
                  setSelectedModelId(model.id);
                }}
              >
                {model.name}
              </MenuItem>
            ))}
          </MenuGroup>,
        ];
      })}
    </MenuButton>
  );

  // The mic takes the send button's place while the message box is empty.
  const micInSendSlot = Boolean(micProvider) && !hasContent && !isRecording && !isTranscribing;
  const sendSlot = isSending ? (
    <IconButton
      icon="stop"
      label={isStopping ? t('assistant.stopping', 'Stopping...') : t('assistant.stop')}
      tooltip
      variant="tonal"
      size="xs"
      onClick={onStop}
      disabled={!onStop || isStopping}
      className="v2-composer__send v2-composer__stop"
    />
  ) : micInSendSlot ? (
    <IconButton icon="mic" label={t('assistant.micStart')} tooltip size="xs" onClick={toggleRecording} className="v2-composer__send" />
  ) : (
    <IconButton
      icon={isTranscribing ? 'hourglass_top' : 'arrow_upward'}
      label={isTranscribing ? t('assistant.micTranscribing') : isRecording ? t('assistant.sendWhileRecording') : t('assistant.send')}
      tooltip
      variant="filled"
      size="xs"
      onClick={handleSendClick}
      disabled={!canSend}
      className="v2-composer__send"
    />
  );

  return (
    <div
      ref={shellRef}
      className={cx('v2-composer', isDraggingOver && 'is-dragging')}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {isDraggingOver && (
        <div className="v2-composer__drop" aria-hidden>
          <Icon name="add_photo_alternate" size={32} />
          <Text variant="label-large">{t('assistant.dropImagesHere')}</Text>
        </div>
      )}

      {header && <div className="v2-composer__header">{header}</div>}

      {(boundContexts.length > 0 || attachedImages.length > 0) && (
        <div className="v2-composer__attachments">
          {boundContexts.map((context) => (
            <InputChip
              key={`${context.type}:${context.id}`}
              label={context.name}
              icon={BOUND_CONTEXT_ICONS[context.type] ?? 'folder_open'}
              disabled={isSending}
              onRemove={() => setBoundContexts((current) => current.filter((c) => c.id !== context.id))}
            />
          ))}
          {attachedImages.map((img) => (
            <span key={img.id} className="v2-composer__thumb">
              <img src={img.preview} alt="" />
              <IconButton icon="close" label={t('assistant.removeImage')} size="xs" variant="filled" onClick={() => setAttachedImages((prev) => prev.filter((i) => i.id !== img.id))} disabled={isSending} />
            </span>
          ))}
        </div>
      )}

      <textarea
        ref={textareaRef}
        className="v2-composer__textarea"
        value={inputText}
        onChange={onInput}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onBlur={() => window.setTimeout(closePickers, 150)}
        placeholder={placeholder || t('assistant.typePlaceholder')}
        enterKeyHint="enter"
        disabled={isSending}
        rows={1}
        aria-label={placeholder || t('assistant.typePlaceholder')}
      />
      <input ref={fileInputRef} type="file" accept="image/*" multiple hidden onChange={onFilePicked} />

      <div className="v2-composer__bar">
        {addMenu}
        {optionsMenu}
        <div className="v2-composer__bar-end">
          <ContextUsage
            used={contextUsageTokens ?? 0}
            limit={selectedModel?.promptLimit?.value}
            unit={selectedModel?.promptLimit?.unit}
            modelLabel={selectedModelLabel}
            usage={usage}
            conversationId={conversationId}
          />
          {modelMenu}
          {micProvider && hasContent && !isSending && !isRecording && !isTranscribing && (
            <IconButton icon="mic" label={t('assistant.micStart')} tooltip size="xs" onClick={toggleRecording} />
          )}
          {(isRecording || isTranscribing) && recordChip}
          {sendSlot}
        </div>
      </div>
      <ToolsPicker choice={toolChoice} open={toolsOpen} onOpenChange={setToolsOpen} anchor={optionsAnchor} />
      <Text as="span" variant="body-small" className="v2-composer__mobile-hint">
        {t('assistant.mobileInputHint', 'Enter for a new line · Tap the arrow to send')}
      </Text>

      <SuggestionList
        open={activePicker !== null}
        anchor={shellRef.current}
        options={pickerOptions}
        activeIndex={selectedIndex}
        onActiveIndexChange={setSelectedIndex}
        onSelect={(index) => (activePicker === 'skill' ? selectSkill(mergedSkillOptions[index]) : selectResource(mentionOptions[index]))}
        loading={isSearchingActivePicker}
        heading={
          isSearchingActivePicker
            ? t('v2.assistant.searching', 'Searching...')
            : activePicker === 'skill'
              ? t('v2.assistant.selectPresetPrompt', 'Select preset prompt')
              : t('v2.assistant.selectResource', 'Select Resource')
        }
        hint={activePicker === 'skill' ? t('assistant.presetPromptEscapeHint', 'Press Esc to keep typing a literal slash.') : undefined}
        emptyText={activePicker === 'skill' ? t('v2.assistant.noPresetPrompts', 'No preset prompts found.') : t('v2.assistant.noMatches', 'No matches found.')}
      />
    </div>
  );
}
