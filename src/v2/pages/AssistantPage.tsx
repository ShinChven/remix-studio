import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import {
  AssistantTurnBusyError,
  AssistantTurnDisconnectedError,
  cancelAssistantTurn,
  answerAssistantQuestions,
  ASSISTANT_ASK_USER_TOOL,
  ASSISTANT_UPDATE_STEPS_TOOL,
  confirmAssistantTool,
  confirmAssistantToolsBatch,
  createAssistantConversation,
  deleteAssistantConversation,
  deleteAssistantConversationResource,
  editAssistantMessage,
  fetchAssistantConversation,
  fetchAssistantConversationAutoMode,
  fetchAssistantConversationBatches,
  fetchAssistantConversationResources,
  fetchAssistantConversations,
  fetchAssistantProviders,
  fetchAssistantMultiAgentState,
  fetchAssistantTools,
  fetchLibrary,
  fetchProject,
  fetchProjectWorkflow,
  sendAssistantMessage,
  streamAssistantTurn,
  summarizeAssistantConversationTitle,
  updateAssistantBatchAutoResume,
  updateAssistantConversation,
  updateAssistantConversationAutoMode,
  type AssistantActiveTurn,
  type AssistantConversation,
  type AssistantConversationResource,
  type AssistantJobBatch,
  type AssistantMessage,
  type AssistantQuestion,
  type AssistantPendingConfirmation,
  type AssistantStatusEvent,
  type AssistantStepItem,
  type AssistantStepStatus,
  type AssistantMultiAgentBlackboardEntry,
  type AssistantMultiAgentPreset,
  type AssistantMultiAgentRun,
  type AssistantToolCallData,
  type AssistantTurnResult,
} from '../../api';
import { filterEnabledAssistantProviders, getCachedAssistantSettings, loadAssistantSettings, normalizeAssistantProviderSelection, rememberAssistantModel, resolveAssistantWorkerModel, saveAssistantSettings } from '../../lib/assistant-provider-settings';
import { consumePwaShareHandoff } from '../../lib/pwa-share';
import { useLiveRefresh } from '../../hooks/useLiveRefresh';
import {
  Badge,
  Button,
  ChatMessage,
  ChatThoughtAccordion,
  Icon,
  IconButton,
  LoadingIndicator,
  SideSheet,
  Text,
  TextField,
  cx,
  useMediaQuery,
} from '../../m3';
import type { Library, Project, Provider } from '../../types';
import { getEnabledTextModelsForProvider } from '../../types';
import { AgentSidePanel, type LiveAgentActivity, type LiveStepEntry } from '../components/assistant/AgentSidePanel';
import { ApprovedToolsDialog } from '../components/assistant/ApprovedToolsDialog';
import { useAutoModeConfirm } from '../components/assistant/useAutoModeConfirm';
import { ChatHistoryDialog } from '../components/assistant/ChatHistoryDialog';
import { McpAppFrame } from '../components/assistant/McpAppFrame';
import { Composer, type AttachedImage, type BoundContext, type ComposerHandle } from '../components/assistant/Composer';
import { AssistantHero } from '../components/assistant/Hero';
import type { ConversationUsage } from '../components/assistant/ContextUsage';
import { MultiAgentRunCard } from '../components/assistant/MultiAgentRunCard';
import { StepTracker } from '../components/assistant/StepTracker';
import { QuestionPanel, QuestionSummary, type QuestionReply } from '../components/assistant/QuestionPanel';
import { Lightbox } from '../components/Lightbox';
import { LibraryPreviewDialog } from '../components/project/LibraryPreviewDialog';
import { ProjectPreviewDialog } from '../components/project/ProjectPreviewDialog';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { JsonView } from '../ui/JsonView';
import { Markdown } from '../ui/Markdown';
import { LoadingState } from '../ui/Page';
import { useToast } from '../ui/useToast';
import { useCopy } from '../lib/useCopy';
import { TopBarActions, TopBarSlotContext } from '../shell/TopBarActions';

type AssistantNavigationState = {
  initialMessage?: string;
  providerId?: string;
  modelId?: string;
  boundContexts?: BoundContext[];
  attachedImages?: AttachedImage[];
  draftMessage?: string;
  draftBoundContexts?: BoundContext[];
  draftAttachedImages?: AttachedImage[];
  /** Composer modes picked on another page (Home) for the first message. */
  multiAgentMode?: boolean;
  webSearchMode?: boolean;
  autoMode?: boolean;
};

/** Per-message mode overrides, for a message sent before state has caught up. */
type SendModes = { multiAgent?: boolean; webSearch?: boolean; autoMode?: boolean };

const BOUND_CONTEXT_LABELS: Record<BoundContext['type'], string> = {
  project: 'Project',
  library: 'Library',
  campaign: 'Campaign',
  post: 'Post',
};

type BoundContextLabel = (typeof BOUND_CONTEXT_LABELS)[BoundContext['type']];

const BOUND_CONTEXT_CHIP_ICONS: Record<BoundContextLabel, string> = {
  Project: 'auto_awesome',
  Library: 'folder_open',
  Campaign: 'campaign',
  Post: 'description',
};

/** A post's route needs its campaign, which the bound-context line does not carry. */
function boundContextHref(type: BoundContextLabel, id: string): string | null {
  if (type === 'Project') return `/project/${id}`;
  if (type === 'Library') return `/library/${id}`;
  if (type === 'Campaign') return `/campaigns/${id}`;
  return null;
}

/**
 * A turn outlives the request that started it, so a dropped connection is only
 * ever a reason to reattach. Six tries with a growing gap covers a tab waking
 * up or a network handing over; past that the transcript on disk is the answer.
 */
const TURN_REATTACH_ATTEMPTS = 6;
const TURN_REATTACH_BASE_DELAY_MS = 500;
const TURN_REATTACH_MAX_DELAY_MS = 8_000;

/**
 * A finished tool call means new rows in the transcript. Pulling them in while
 * the loop is still running is what makes a reattached page show the work as it
 * happens rather than a spinner; the delay keeps a burst of parallel calls to
 * one fetch.
 */
const TRANSCRIPT_REFRESH_DEBOUNCE_MS = 800;

/** Sleep that gives up as soon as the turn stream is abandoned. */
function waitFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    signal.addEventListener('abort', finish);
  });
}

type TurnOutcome =
  | { status: 'done'; result: AssistantTurnResult | null }
  | { status: 'abandoned' };

function formatToolTitle(toolName: string | null | undefined) {
  const raw = String(toolName || 'tool');
  return raw
    .split(/[_-]/g)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/** The questions an `ask_user` call carries, dropping any malformed entry. */
function questionsFromArgs(args: unknown): AssistantQuestion[] {
  const list = (args && typeof args === 'object' ? (args as { questions?: unknown }).questions : null);
  if (!Array.isArray(list)) return [];
  return list.filter((q): q is AssistantQuestion =>
    Boolean(q) && typeof q.question === 'string' && Array.isArray(q.options));
}

const VALID_STEP_STATUSES = new Set<AssistantStepStatus>(['pending', 'in_progress', 'done', 'skipped', 'failed']);

function stepsFromRaw(raw: unknown): AssistantStepItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): AssistantStepItem[] => {
    if (!entry || typeof entry !== 'object') return [];
    const title = typeof (entry as { title?: unknown }).title === 'string'
      ? (entry as { title: string }).title.trim()
      : '';
    const status = (entry as { status?: unknown }).status as AssistantStepStatus;
    if (!title || !VALID_STEP_STATUSES.has(status)) return [];
    return [{ title, status }];
  });
}

function stepsFromArgs(args: unknown): AssistantStepItem[] {
  const list = args && typeof args === 'object' ? (args as { steps?: unknown }).steps : null;
  return stepsFromRaw(list);
}

function unwrapToolResult(content: string | null | undefined) {
  if (!content) return '';
  const match = content.match(/<tool_result\b[^>]*>([\s\S]*?)<\/tool_result>/i);
  return (match?.[1] ?? content).trim();
}

function parseAssistantContent(content: string | null | undefined) {
  if (!content) {
    return {
      thoughtContent: null,
      responseContent: null,
    };
  }

  let thoughtParts: string[] = [];
  let cleanResponse = content;

  // 1. Extract closed <think>...</think> blocks
  const thinkClosedRegex = /<think>([\s\S]*?)<\/think>/gi;
  let match;
  while ((match = thinkClosedRegex.exec(content)) !== null) {
    thoughtParts.push(match[1].trim());
  }
  cleanResponse = cleanResponse.replace(thinkClosedRegex, '');

  // 2. Extract unclosed <think> block (happens during streaming or incomplete response)
  const unclosedThinkRegex = /<think>([\s\S]*)$/i;
  const unclosedMatch = cleanResponse.match(unclosedThinkRegex);
  if (unclosedMatch) {
    thoughtParts.push(unclosedMatch[1].trim());
    cleanResponse = cleanResponse.replace(unclosedThinkRegex, '');
  }

  // 3. Clean up stray tags and normalize whitespace
  let thoughtContent = thoughtParts.length > 0 
    ? thoughtParts.join('\n\n').replace(/<\/?think>/gi, '').replace(/\n{3,}/g, '\n\n').trim() 
    : null;

  cleanResponse = cleanResponse.replace(/<\/?think>/gi, '').trim() || null;

  return {
    thoughtContent: thoughtContent || null,
    responseContent: cleanResponse,
  };
}

/**
 * Extract embedded [IMAGE_ATTACHMENTS] base64 data URIs from user message content.
 * Returns clean text (block removed) and an array of data URIs for rendering.
 */
async function compressDataUrlImage(dataUrl: string): Promise<string> {
  const MAX_DIM = 1024;
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const { width, height } = img;
      let targetW = width;
      let targetH = height;
      if (Math.max(width, height) > MAX_DIM) {
        if (width >= height) {
          targetW = MAX_DIM;
          targetH = Math.round((height / width) * MAX_DIM);
        } else {
          targetH = MAX_DIM;
          targetW = Math.round((width / height) * MAX_DIM);
        }
      }
      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) { reject(new Error('Canvas not available')); return; }
      ctx.drawImage(img, 0, 0, targetW, targetH);
      resolve(canvas.toDataURL('image/jpeg', 0.7));
    };
    img.onerror = () => reject(new Error('Image load failed'));
    img.src = dataUrl;
  });
}

function parseUserMessageImages(content: string): { textContent: string; images: string[] } {
  const blockMatch = content.match(/\[IMAGE_ATTACHMENTS\]([\s\S]*?)\[\/IMAGE_ATTACHMENTS\]\n?/);
  if (!blockMatch) return { textContent: content, images: [] };
  const imageLines = blockMatch[1].trim().split('\n').map((l) => l.trim()).filter((l) => l.startsWith('data:image/'));
  const textContent = content.replace(blockMatch[0], '').trim();
  return { textContent, images: imageLines };
}

function prettyToolData(value: unknown) {
  if (value == null) return '';
  if (typeof value === 'string') {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}


function summarizePendingConfirmation(
  pendingConfirmation: AssistantPendingConfirmation | null,
) {
  if (!pendingConfirmation) return '';
  if (pendingConfirmation.summary) return pendingConfirmation.summary;
  
  const args = pendingConfirmation.toolArgsJson && typeof pendingConfirmation.toolArgsJson === 'object'
    ? pendingConfirmation.toolArgsJson as Record<string, unknown>
    : {};

  switch (pendingConfirmation.toolName) {
    case 'create_library':
      return `Create a text library named "${String(args.name ?? '')}".`;
    case 'update_library':
      return `Rename library "${String(args.library_id ?? '')}" to "${String(args.name ?? '')}".`;
    case 'create_prompt':
      return `Create one prompt in library "${String(args.library_id ?? '')}".`;
    case 'batch_create_prompts': {
      const count = Array.isArray(args.items) ? args.items.length : 0;
      return `Create ${count} prompt${count === 1 ? '' : 's'} in library "${String(args.library_id ?? '')}".`;
    }
    case 'update_prompt': {
      const fields = ['content', 'title', 'tags'].filter((key) => Object.prototype.hasOwnProperty.call(args, key));
      return `Update prompt "${String(args.item_id ?? '')}" in library "${String(args.library_id ?? '')}"${fields.length ? ` (${fields.join(', ')})` : ''}.`;
    }
    case 'delete_library_items': {
      const count = Array.isArray(args.item_ids) ? new Set(args.item_ids).size : 0;
      return `Move ${count} item${count === 1 ? '' : 's'} from library "${String(args.library_id ?? '')}" to the Recycle Bin.`;
    }
    case 'create_skill':
      return `Create assistant skill "${String(args.title ?? '')}".`;
    case 'update_skill':
      return `Update assistant skill "${String(args.skill_id ?? '')}".`;
    case 'delete_skill':
      return `Permanently delete assistant skill "${String(args.skill_id ?? '')}".`;
    case 'create_project_with_workflow': {
      const workflowCount = Array.isArray(args.workflowItems) ? args.workflowItems.length : 0;
      return `Create a ${String(args.type ?? 'new')} project named "${String(args.name ?? '')}" with ${workflowCount} workflow item${workflowCount === 1 ? '' : 's'}.`;
    }
    case 'update_project': {
      const workflowCount = Array.isArray(args.workflowItems) ? args.workflowItems.length : null;
      return workflowCount == null
        ? `Update project "${String(args.projectId ?? '')}".`
        : `Update project "${String(args.projectId ?? '')}" and replace its workflow with ${workflowCount} item${workflowCount === 1 ? '' : 's'}. Existing workflow items not included will be removed.`;
    }
    case 'draft_jobs': {
      const count = typeof args.count === 'number' ? args.count : 0;
      return `Stage ${count} draft job${count === 1 ? '' : 's'} on project "${String(args.projectId ?? '')}". Drafts do not run until they are started.`;
    }
    case 'start_jobs': {
      const count = typeof args.count === 'number' ? args.count : null;
      return count == null
        ? `Start every draft job on project "${String(args.projectId ?? '')}". This runs generation and spends provider credits.`
        : `Start ${count} draft job${count === 1 ? '' : 's'} on project "${String(args.projectId ?? '')}". This runs generation and spends provider credits.`;
    }
    case 'create_campaign':
      return `Create campaign "${String(args.name ?? '')}".`;
    case 'update_campaign': {
      const fields = ['name', 'description', 'status', 'socialAccountIds'].filter((key) => Object.prototype.hasOwnProperty.call(args, key));
      return `Update campaign "${String(args.campaignId ?? '')}"${fields.length ? ` (${fields.join(', ')})` : ''}.`;
    }
    case 'create_post':
      return `Create a post in campaign "${String(args.campaignId ?? '')}".`;
    case 'update_post': {
      const fields = ['textContent', 'scheduledAt', 'status'].filter((key) => Object.prototype.hasOwnProperty.call(args, key));
      return `Update post "${String(args.postId ?? '')}"${fields.length ? ` (${fields.join(', ')})` : ''}.`;
    }
    case 'update_post_text':
      return `Update text for post "${String(args.postId ?? '')}".`;
    case 'add_media_to_post':
      return `Add media to post "${String(args.postId ?? '')}".`;
    case 'schedule_post':
      return `Schedule post "${String(args.postId ?? '')}".`;
    default:
      return `Apply ${pendingConfirmation.toolName}.`;
  }
}




/**
 * The composer floats over the thread, so the thread's bottom padding has to track
 * its real height (toolbar wrap, attachments, question panel, phone hint) or the
 * last message's footer ends up hidden behind it.
 */
function composerDockRef(el: HTMLDivElement | null) {
  const host = el?.parentElement;
  if (!el || !host || typeof ResizeObserver === 'undefined') return;
  const ro = new ResizeObserver(() => {
    host.style.setProperty('--v2-composer-h', `${el.offsetHeight}px`);
  });
  ro.observe(el);
  return () => {
    ro.disconnect();
    host.style.removeProperty('--v2-composer-h');
  };
}

export function AssistantPage() {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const copyToClipboard = useCopy();
  // Wide enough to keep the conversation list docked beside the chat.
  const docked = useMediaQuery('(min-width: 1200px)', true);
  const topBarSlot = useContext(TopBarSlotContext);
  const { id: routeId } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const location = useLocation();

  // ─── State ───
  const [conversations, setConversations] = useState<AssistantConversation[]>([]);
  const activeConversationId = routeId || null;
  const [messages, setMessages] = useState<AssistantMessage[]>([]);
  const [resources, setResources] = useState<AssistantConversationResource[]>([]);
  const [jobBatches, setJobBatches] = useState<AssistantJobBatch[]>([]);
  const [pendingConfirmation, setPendingConfirmation] = useState<AssistantPendingConfirmation | null>(null);
  const [pendingConfirmations, setPendingConfirmations] = useState<AssistantPendingConfirmation[]>([]);
  const [multiAgentRuns, setMultiAgentRuns] = useState<AssistantMultiAgentRun[]>([]);
  const [blackboardEntries, setBlackboardEntries] = useState<AssistantMultiAgentBlackboardEntry[]>([]);
  const [liveSteps, setLiveSteps] = useState<LiveStepEntry[]>([]);
  const [liveTrackerSteps, setLiveTrackerSteps] = useState<AssistantStepItem[] | null>(null);
  const [liveAgentActivity, setLiveAgentActivity] = useState<Record<string, LiveAgentActivity>>({});
  const [inspectedAgentId, setInspectedAgentId] = useState<string | null>(null);
  const [inspectedCoordinatorRunId, setInspectedCoordinatorRunId] = useState<string | null>(null);
  const [inspectedBlackboardRunId, setInspectedBlackboardRunId] = useState<string | null>(null);
  const [historyDialogOpen, setHistoryDialogOpen] = useState(false);

  // Modes handed over from another page (Home) with the first message. Read
  // once at mount: they seed the state below and win over async defaults.
  const handoffModesRef = useRef(location.state as AssistantNavigationState | null);
  const handoffModes = handoffModesRef.current;
  const [multiAgentMode, setMultiAgentMode] = useState<boolean>(() => handoffModes?.multiAgentMode ?? getCachedAssistantSettings()?.multiAgentEnabled ?? false);
  const [webSearchMode, setWebSearchMode] = useState<boolean>(() => handoffModes?.webSearchMode ?? getCachedAssistantSettings()?.webSearchEnabled ?? false);
  const [workerProviderId, setWorkerProviderId] = useState<string | null>(() => getCachedAssistantSettings()?.multiAgentWorkerProviderId ?? null);
  const [workerModelId, setWorkerModelId] = useState<string | null>(() => getCachedAssistantSettings()?.multiAgentWorkerModelId ?? null);
  const [multiAgentPresets, setMultiAgentPresets] = useState<AssistantMultiAgentPreset[]>(() => getCachedAssistantSettings()?.multiAgentPresets ?? []);

  const [providers, setProviders] = useState<Provider[]>([]);
  const [selectedProviderId, setSelectedProviderId] = useState<string>(() => getCachedAssistantSettings()?.lastProviderId || '');
  const [selectedModelId, setSelectedModelId] = useState<string>(() => getCachedAssistantSettings()?.lastModelId || '');
  const initialNavigationState = location.state as AssistantNavigationState | null;
  const [composerDraft, setComposerDraft] = useState(() => ({
    inputText: initialNavigationState?.draftMessage || '',
    boundContexts: initialNavigationState?.draftBoundContexts || [],
    attachedImages: initialNavigationState?.draftAttachedImages || [],
    key: 0,
  }));

  /** Tool name → the `ui://` MCP App view its results render with. */
  const [appViews, setAppViews] = useState<Record<string, string>>({});
  useEffect(() => {
    let cancelled = false;
    fetchAssistantTools()
      .then(({ tools }) => {
        if (cancelled) return;
        setAppViews(Object.fromEntries(tools.flatMap((tool) => (tool.appResourceUri ? [[tool.name, tool.appResourceUri]] : []))));
      })
      .catch(() => {
        // Without the list the chat shows tool results as JSON, as before.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    rememberAssistantModel(selectedProviderId, selectedModelId);
  }, [selectedProviderId, selectedModelId]);
  
  const [isSending, setIsSending] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<string | null>(null);
  const [currentThinkingTitle, setCurrentThinkingTitle] = useState('');
  const [currentToolTitle, setCurrentToolTitle] = useState('');
  const [previewProject, setPreviewProject] = useState<Project | null>(null);
  const [previewLibrary, setPreviewLibrary] = useState<Library | null>(null);
  const [previewSelectedTags, setPreviewSelectedTags] = useState<string[]>([]);
  const [previewTagMatchMode, setPreviewTagMatchMode] = useState<'and' | 'or'>('or');
  const [isFetchingPreview, setIsFetchingPreview] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [rightPanelOpen, setRightPanelOpen] = useState(() => {
    const saved = localStorage.getItem('assistant-right-panel-open');
    if (window.innerWidth < 1200) return false;
    return saved !== 'false';
  });

  useEffect(() => {
    localStorage.setItem('assistant-right-panel-open', String(rightPanelOpen));
  }, [rightPanelOpen]);

  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [approvedToolsModalOpen, setApprovedToolsModalOpen] = useState(false);

  // Auto mode: per conversation, off by default. Turning it on asks first;
  // turning it off is immediate. On the new-chat screen the choice is held
  // here and saved with the conversation when the first message creates it.
  // New chats start with the last Ask/Auto choice; an open chat loads its own.
  const rememberedAutoMode = () => getCachedAssistantSettings()?.autoModeEnabled ?? false;
  const [autoMode, setAutoMode] = useState(() => handoffModes?.autoMode ?? (activeConversationId ? false : rememberedAutoMode()));
  // Previous conversation id, so "new chat → Ask" only happens on a real
  // switch away from a chat, not on mount (StrictMode runs effects twice,
  // which would otherwise wipe a mode handed over from Home).
  const autoModeConversationRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const previous = autoModeConversationRef.current;
    autoModeConversationRef.current = activeConversationId;
    if (!activeConversationId) {
      if (previous) setAutoMode(rememberedAutoMode());
      return;
    }
    // A chat just created from the new-chat screen already carries the choice.
    if (justCreatedIdRef.current === activeConversationId) return;
    setAutoMode(false);
    let cancelled = false;
    fetchAssistantConversationAutoMode(activeConversationId)
      .then((res) => { if (!cancelled) setAutoMode(res.enabled); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [activeConversationId]);

  const saveAutoMode = useCallback(async (enabled: boolean) => {
    void saveAssistantSettings({ autoModeEnabled: enabled }).catch(() => {});
    if (!activeConversationId) {
      setAutoMode(enabled);
      return;
    }
    const previous = autoMode;
    setAutoMode(enabled);
    try {
      const res = await updateAssistantConversationAutoMode(activeConversationId, enabled);
      setAutoMode(res.enabled);
    } catch {
      setAutoMode(previous);
      toast.error(t('v2.assistant.autoMode.saveFailed', 'Failed to update auto mode'));
    }
  }, [activeConversationId, autoMode, t, toast]);

  const { requestAutoMode: handleRequestAutoMode, confirmDialog: autoModeConfirmDialog } = useAutoModeConfirm(saveAutoMode);

  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editingMessageContent, setEditingMessageContent] = useState('');

  const [isReconnecting, setIsReconnecting] = useState(false);
  // Stop was pressed; the turn's stream is still open until the loop winds down.
  const [isStopping, setIsStopping] = useState(false);

  const justCreatedIdRef = useRef<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const composerHandleRef = useRef<ComposerHandle | null>(null);

  // ─── Live turn plumbing ───
  // The turn runs on the server, not in this tab. These three refs are all it
  // takes to leave one and come back to it: where we got to in its event
  // stream, which conversation we are following, and the handle that lets us
  // let go of the stream (never the turn) when the user moves on.
  const turnSeqRef = useRef(0);
  const streamingConversationRef = useRef<string | null>(null);
  const turnAbortRef = useRef<AbortController | null>(null);
  const activeConversationIdRef = useRef<string | null>(activeConversationId);
  activeConversationIdRef.current = activeConversationId;
  const isSendingRef = useRef(false);
  isSendingRef.current = isSending;

  const transcriptRefreshRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const multiAgentRefreshRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scheduleMultiAgentRefresh = useCallback(() => {
    const conversationId = streamingConversationRef.current ?? activeConversationIdRef.current;
    if (!conversationId || multiAgentRefreshRef.current) return;
    multiAgentRefreshRef.current = setTimeout(async () => {
      multiAgentRefreshRef.current = null;
      if (activeConversationIdRef.current !== conversationId) return;
      try {
        const data = await fetchAssistantMultiAgentState(conversationId);
        if (activeConversationIdRef.current !== conversationId) return;
        setMultiAgentRuns(data.multiAgentRuns);
        setBlackboardEntries(data.blackboardEntries);
        setPendingConfirmations(data.pendingConfirmations);
      } catch {
        // non-critical live refresh
      }
    }, 350);
  }, []);

  /**
   * Pull the transcript rows a running turn has already written — the assistant
   * messages and tool results behind the progress line — so the conversation
   * fills in as the loop works instead of all at once when it ends.
   */
  const scheduleTranscriptRefresh = useCallback(() => {
    const conversationId = streamingConversationRef.current;
    if (!conversationId || transcriptRefreshRef.current) return;
    transcriptRefreshRef.current = setTimeout(async () => {
      transcriptRefreshRef.current = null;
      if (streamingConversationRef.current !== conversationId) return;
      try {
        const data = await fetchAssistantConversation(conversationId);
        // The turn may have ended (and been settled) while this was in flight.
        if (streamingConversationRef.current !== conversationId) return;
        if (activeConversationIdRef.current !== conversationId) return;
        setMessages(data.messages);
        setResources(data.resources);
        setJobBatches(data.jobBatches);
        setMultiAgentRuns(data.multiAgentRuns);
        setBlackboardEntries(data.blackboardEntries);
        setPendingConfirmations(data.pendingConfirmations);
      } catch {
        // Mid-turn nicety — the settle at the end of the turn is the real one.
      }
    }, TRANSCRIPT_REFRESH_DEBOUNCE_MS);
  }, []);

  useEffect(() => () => {
    if (transcriptRefreshRef.current) clearTimeout(transcriptRefreshRef.current);
    if (multiAgentRefreshRef.current) clearTimeout(multiAgentRefreshRef.current);
  }, []);

  /** Progress line updates, shared by every path that reads a turn stream. */
  const handleTurnStatusEvent = useCallback((event: AssistantStatusEvent, seq: number) => {
    turnSeqRef.current = seq;
    setIsReconnecting(false);
    const agentId = typeof event.agentId === 'string' ? event.agentId : null;

    if (
      event.type === 'multi_agent_started' ||
      event.type === 'agent_spawned' ||
      event.type === 'agent_status_changed' ||
      event.type === 'agent_completed' ||
      event.type === 'multi_agent_completed'
    ) {
      scheduleMultiAgentRefresh();
      if (agentId && event.type === 'agent_status_changed' && typeof event.status === 'string') {
        setLiveAgentActivity((prev) => ({
          ...prev,
          [agentId]: { ...(prev[agentId] ?? {}), status: event.status as string },
        }));
      }
      if (agentId && event.type === 'agent_completed') {
        setLiveAgentActivity((prev) => {
          const next = { ...prev };
          delete next[agentId];
          return next;
        });
      }
      return;
    }

    if (agentId) {
      // Worker-scoped event: update that worker's live activity preview.
      if (event.type === 'provider_thinking' && typeof event.title === 'string') {
        setLiveAgentActivity((prev) => ({
          ...prev,
          [agentId]: { ...(prev[agentId] ?? {}), thinking: event.title as string, tool: undefined },
        }));
      } else if (event.type === 'tool_call_started') {
        const label = formatToolTitle((event as any).call?.name);
        setLiveAgentActivity((prev) => ({
          ...prev,
          [agentId]: { ...(prev[agentId] ?? {}), tool: label },
        }));
      } else if (event.type === 'tool_call_finished' || event.type === 'confirmation_required') {
        scheduleMultiAgentRefresh();
      }
      return;
    }

    // Another tab (or this one, before a reload) may have pressed Stop.
    if (event.type === 'stop_requested') setIsStopping(true);
    if (event.type === 'steps_updated') {
      const steps = stepsFromRaw(event.steps);
      if (steps.length > 0) setLiveTrackerSteps(steps);
      return;
    }
    if (event.type === 'provider_thinking' && typeof event.title === 'string') {
      setCurrentThinkingTitle(event.title);
      setCurrentToolTitle('');
    }
    if (event.type === 'tool_call_started') {
      const call = (event as any).call;
      if (call?.name === ASSISTANT_UPDATE_STEPS_TOOL) return;
      const label = formatToolTitle(call?.name);
      setCurrentToolTitle(label);
      setLiveSteps((prev) => [
        ...prev.slice(-24),
        { id: String(call?.id || `${Date.now()}-${seq}`), label, status: 'running', timestamp: Date.now() },
      ]);
    }
    if (event.type === 'tool_call_finished') {
      const call = (event as any).call;
      if (call?.name === ASSISTANT_UPDATE_STEPS_TOOL) return;
      const isErr = Boolean((event as any).isError);
      setCurrentToolTitle(formatToolTitle(call?.name));
      setLiveSteps((prev) =>
        prev.map((step) => (step.id === String(call?.id) ? { ...step, status: isErr ? 'error' : 'done' } : step)),
      );
      scheduleTranscriptRefresh();
    }
    if (event.type === 'confirmation_required') {
      setCurrentToolTitle(formatToolTitle((event as any).call?.name));
    }
  }, [scheduleMultiAgentRefresh, scheduleTranscriptRefresh]);

  /**
   * Read one turn to its verdict, reconnecting to the server-side loop whenever
   * the pipe breaks. `start` receives the abort signal so leaving the page (or
   * switching chats) drops the stream without touching the turn behind it.
   */
  const consumeTurn = useCallback(async (
    conversationId: string,
    start: (signal: AbortSignal) => Promise<AssistantTurnResult | null>,
  ): Promise<TurnOutcome> => {
    turnAbortRef.current?.abort();
    const controller = new AbortController();
    turnAbortRef.current = controller;
    streamingConversationRef.current = conversationId;

    let attempt = 0;
    let next = () => start(controller.signal);
    try {
      while (true) {
        try {
          const result = await next();
          setIsReconnecting(false);
          return { status: 'done', result };
        } catch (e) {
          if (controller.signal.aborted) return { status: 'abandoned' };
          const recoverable = e instanceof AssistantTurnDisconnectedError;
          if (!recoverable || attempt >= TURN_REATTACH_ATTEMPTS) throw e;
          attempt += 1;
          setIsReconnecting(true);
          await waitFor(
            Math.min(TURN_REATTACH_BASE_DELAY_MS * 2 ** (attempt - 1), TURN_REATTACH_MAX_DELAY_MS),
            controller.signal,
          );
          if (controller.signal.aborted) return { status: 'abandoned' };
          next = () => streamAssistantTurn(
            conversationId,
            turnSeqRef.current,
            handleTurnStatusEvent,
            controller.signal,
          );
        }
      }
    } finally {
      setIsReconnecting(false);
      if (turnAbortRef.current === controller) turnAbortRef.current = null;
      if (streamingConversationRef.current === conversationId) streamingConversationRef.current = null;
    }
  }, [handleTurnStatusEvent]);

  /** Settle the view on the persisted transcript once a turn ends. */
  const settleAfterTurn = useCallback(async (
    conversationId: string,
    result: AssistantTurnResult | null,
  ) => {
    const data = await fetchAssistantConversation(conversationId);
    if (activeConversationIdRef.current !== conversationId) return data;
    setMessages(data.messages);
    setResources(data.resources);
    setJobBatches(data.jobBatches);
    setMultiAgentRuns(data.multiAgentRuns);
    setBlackboardEntries(data.blackboardEntries);
    setPendingConfirmations(data.pendingConfirmations);
    setLiveAgentActivity({});
    setLiveTrackerSteps(null);
    if (result && result.kind === 'awaiting_confirmation' && 'confirmation' in result) {
      setPendingConfirmation(result.confirmation);
    } else {
      setPendingConfirmation(data.pendingConfirmation);
    }
    return data;
  }, []);

  /** Clear the sending state, unless another turn stream has already taken over. */
  const releaseTurnIndicator = useCallback(() => {
    if (streamingConversationRef.current) return;
    setIsSending(false);
    setIsStopping(false);
    setCurrentThinkingTitle('');
    setCurrentToolTitle('');
  }, []);

  /**
   * A turn we gave up following is not a turn that failed — the work carries on
   * server-side. Say so, and show the transcript as the server has it rather
   * than rolling anything back.
   */
  const handleLostTurn = useCallback(async (conversationId: string) => {
    toast.error(t('assistant.reconnectFailed', 'Lost track of the assistant — reloading the chat.'));
    await settleAfterTurn(conversationId, null).catch(() => {});
  }, [settleAfterTurn, t]);

  // ─── Load providers & multi-agent settings ───
  useEffect(() => {
    Promise.all([fetchAssistantProviders(), loadAssistantSettings()])
      .then(([data, settings]) => {
        // An open conversation sets its own model; otherwise start from the account's last pick.
        setSelectedProviderId((current) => current || settings.lastProviderId || '');
        setSelectedModelId((current) => current || settings.lastModelId || '');
        if (handoffModesRef.current?.multiAgentMode === undefined) setMultiAgentMode(settings.multiAgentEnabled);
        if (handoffModesRef.current?.webSearchMode === undefined) setWebSearchMode(settings.webSearchEnabled);
        if (handoffModesRef.current?.autoMode === undefined && !activeConversationIdRef.current) setAutoMode(settings.autoModeEnabled);
        // A worker model whose provider or model was removed falls back to the Coordinator's.
        const worker = resolveAssistantWorkerModel(data.providers, settings.multiAgentWorkerProviderId, settings.multiAgentWorkerModelId);
        setWorkerProviderId(worker.providerId);
        setWorkerModelId(worker.modelId);
        setMultiAgentPresets(settings.multiAgentPresets);
        setProviders(filterEnabledAssistantProviders(data.providers, settings.enabledProviderIds));
      })
      .catch(() => {});
  }, []);

  const handleToggleMultiAgentMode = useCallback((enabled: boolean) => {
    setMultiAgentMode(enabled);
    void saveAssistantSettings({ multiAgentEnabled: enabled }).catch(() => {});
  }, []);

  const handleToggleWebSearchMode = useCallback((enabled: boolean) => {
    setWebSearchMode(enabled);
    void saveAssistantSettings({ webSearchEnabled: enabled }).catch(() => {});
  }, []);

  const handleChangeWorkerModel = useCallback((providerId: string | null, modelId: string | null) => {
    setWorkerProviderId(providerId);
    setWorkerModelId(modelId);
    void saveAssistantSettings({ multiAgentWorkerProviderId: providerId, multiAgentWorkerModelId: modelId }).catch(() => {});
  }, []);

  useEffect(() => {
    if (providers.length === 0) return;
    const normalizedSelection = normalizeAssistantProviderSelection(
      providers,
      selectedProviderId,
      selectedModelId,
    );

    if (normalizedSelection.providerId !== selectedProviderId) {
      setSelectedProviderId(normalizedSelection.providerId);
    }
    if (normalizedSelection.modelId !== selectedModelId) {
      setSelectedModelId(normalizedSelection.modelId);
    }
  }, [providers, selectedModelId, selectedProviderId]);

  // ─── Load conversations (sidebar caps at the 50 most recent) ───
  const loadConversations = useCallback(async () => {
    try {
      const data = await fetchAssistantConversations(undefined, 50);
      setConversations(data.conversations);
      return data.conversations;
    } catch {
      // silent
      return [];
    } finally {
      setIsLoading(false);
    }
  }, []);

  /**
   * Follow a turn that is already running server-side — after a reload, after
   * a sleeping tab wakes, or when a send lands on a conversation that is still
   * busy. Replaying from sequence 0 catches the progress line up to whatever
   * the turn is doing right now.
   */
  const attachToActiveTurn = useCallback(async (
    conversationId: string,
    activeTurn?: AssistantActiveTurn | null,
  ) => {
    if (streamingConversationRef.current === conversationId) return;
    turnSeqRef.current = 0;
    setIsSending(true);
    setIsStopping(activeTurn?.stopping === true);
    setPendingConfirmation(null);
    setCurrentThinkingTitle('');
    setCurrentToolTitle('');
    // The snapshot that came with the conversation gives the progress line
    // something to say before the first live frame arrives.
    if (activeTurn?.lastEvent) handleTurnStatusEvent(activeTurn.lastEvent, 0);

    try {
      const outcome = await consumeTurn(conversationId, (signal) =>
        streamAssistantTurn(conversationId, 0, handleTurnStatusEvent, signal));
      if (outcome.status === 'abandoned') return;
      await settleAfterTurn(conversationId, outcome.result);
      loadConversations();
    } catch (e) {
      if (activeConversationIdRef.current !== conversationId) return;
      if (e instanceof AssistantTurnDisconnectedError) {
        await handleLostTurn(conversationId);
      } else {
        toast.error((e as Error)?.message || 'Failed to follow the assistant');
        await settleAfterTurn(conversationId, null).catch(() => {});
      }
    } finally {
      releaseTurnIndicator();
    }
  }, [consumeTurn, handleTurnStatusEvent, settleAfterTurn, releaseTurnIndicator, handleLostTurn, loadConversations]);

  const handleOpenPreview = async (type: 'project' | 'library', id: string) => {
    if (isFetchingPreview) return;
    setIsFetchingPreview(true);
    try {
      if (type === 'project') {
        const [proj, workflow] = await Promise.all([
          fetchProject(id),
          fetchProjectWorkflow(id),
        ]);
        setPreviewProject({ ...proj, workflow });
      } else {
        const lib = await fetchLibrary(id);
        setPreviewLibrary(lib);
      }
    } catch (e) {
      toast.error((e as Error)?.message || `Failed to fetch ${type} details`);
    } finally {
      setIsFetchingPreview(false);
    }
  };

  useEffect(() => {
    loadConversations();
  }, [loadConversations]);

  const initializedRef = useRef(
    typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('from') === 'extension'
  );

  // ─── Load conversation messages ───
  const loadConversation = useCallback(async (id: string) => {
    try {
      const data = await fetchAssistantConversation(id);
      let conversation = data.conversation;

      if (providers.length > 0) {
        const normalizedSelection = normalizeAssistantProviderSelection(
          providers,
          conversation.providerId || '',
          conversation.modelConfigId || '',
        );

        const shouldUpdateConversation = normalizedSelection.providerId
          && (
            conversation.providerId !== normalizedSelection.providerId
            || conversation.modelConfigId !== normalizedSelection.modelId
          );

        if (shouldUpdateConversation) {
          const updated = await updateAssistantConversation(id, {
            providerId: normalizedSelection.providerId,
            modelConfigId: normalizedSelection.modelId,
          });
          conversation = updated.conversation;
        }
      }

      setMessages(data.messages);
      setResources(data.resources);
      setJobBatches(data.jobBatches);
      setMultiAgentRuns(data.multiAgentRuns);
      setBlackboardEntries(data.blackboardEntries);
      setPendingConfirmations(data.pendingConfirmations);
      setInspectedAgentId(null);
      setInspectedCoordinatorRunId(null);
      setInspectedBlackboardRunId(null);
      setLiveSteps([]);
      setLiveTrackerSteps(null);
      if (conversation.providerId) setSelectedProviderId(conversation.providerId);
      if (conversation.modelConfigId) setSelectedModelId(conversation.modelConfigId);
      // A confirmation the conversation is still waiting on lives in the
      // database, so the card comes back with the transcript rather than being
      // lost with the request that raised it.
      setPendingConfirmation(data.pendingConfirmation);
      // A turn still running is picked back up here: the loop kept going while
      // the page was away, and its event stream resumes where this tab can see
      // it — thinking, tool calls and all.
      if (data.activeTurn) {
        void attachToActiveTurn(id, data.activeTurn);
      }
    } catch {
      toast.error('Failed to load conversation');
    }
  }, [providers, attachToActiveTurn]);


  // Handle initial message from dashboard
  const handledDraftRef = useRef(false);
  useEffect(() => {
    if (handledDraftRef.current) return;
    const state = location.state as AssistantNavigationState | null;
    if (!state) return;

    const draftContexts = state.draftBoundContexts || [];
    const draftImages = state.draftAttachedImages || [];
    const hasDraft = state.draftMessage !== undefined || draftContexts.length > 0 || draftImages.length > 0;
    if (!hasDraft) return;

    handledDraftRef.current = true;
    initializedRef.current = true;
    localStorage.removeItem('assistant_last_conversation');
    setComposerDraft((current) => ({
      inputText: state.draftMessage || '',
      boundContexts: draftContexts,
      attachedImages: draftImages,
      key: current.key + 1,
    }));
    navigate(location.pathname, { replace: true, state: {} });
  }, [location, navigate]);

  const handledInitialRef = useRef(false);
  useEffect(() => {
    if (handledInitialRef.current) return;
    const state = location.state as AssistantNavigationState | null;
    if (state && (state.initialMessage !== undefined || (state.attachedImages && state.attachedImages.length > 0))) {
      handledInitialRef.current = true;
      initializedRef.current = true; // Mark as initialized to prevent auto-select from running
      const { initialMessage, providerId, modelId, boundContexts: initialContexts, attachedImages: initialImages } = state;
      if (providerId) setSelectedProviderId(providerId);
      if (modelId) setSelectedModelId(modelId);
      const modes: SendModes = { multiAgent: state.multiAgentMode, webSearch: state.webSearchMode, autoMode: state.autoMode };
      if (modes.multiAgent !== undefined) setMultiAgentMode(modes.multiAgent);
      if (modes.webSearch !== undefined) setWebSearchMode(modes.webSearch);
      if (modes.autoMode !== undefined) setAutoMode(modes.autoMode);
      // Removed initial contexts/images setters as they are now managed by Composer
      handleSend(initialMessage || '', initialContexts || [], initialImages || [], providerId, modelId, modes);
      navigate(location.pathname, { replace: true, state: {} });
    }
  }, [location, navigate]);

  // Handle data from Chrome extension via window.postMessage or from PWA share via sessionStorage
  const handledExtensionRef = useRef(false);
  const applyToComposer = useCallback(async (payload: { type: string; data: string; name?: string }) => {
    if (handledExtensionRef.current) return;
    if (payload.type !== 'text' && payload.type !== 'image') return;

    if (payload.type === 'text') {
      handledExtensionRef.current = true;
      initializedRef.current = true;
      const text = String(payload.data || '');
      setComposerDraft((current) => ({
        inputText: current.inputText ? `${current.inputText}\n\n${text}` : text,
        boundContexts: current.boundContexts,
        attachedImages: current.attachedImages,
        key: current.key + 1,
      }));
      return;
    }

    // payload.type === 'image' — compress first so a failure doesn't trap the ref
    try {
      const compressed = await compressDataUrlImage(payload.data);
      if (handledExtensionRef.current) return;
      handledExtensionRef.current = true;
      initializedRef.current = true;
      const image: AttachedImage = {
        id: `img-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        preview: compressed,
        base64: compressed,
      };
      setComposerDraft((current) => ({
        inputText: current.inputText || (payload.name ? String(payload.name) : ''),
        boundContexts: current.boundContexts,
        attachedImages: [...current.attachedImages, image],
        key: current.key + 1,
      }));
    } catch {
      toast.error('Failed to load shared image');
    }
  }, []);

  useEffect(() => {
    const handleExtensionMessage = async (event: MessageEvent) => {
      if (event.data?.type !== 'REMIX_STUDIO_EXTENSION_IMPORT') return;
      const payload = event.data.payload;
      if (!payload || payload.target !== 'chat') return;
      window.postMessage({ type: 'REMIX_STUDIO_EXTENSION_ACK' }, '*');
      await applyToComposer(payload);

      const currentParams = new URLSearchParams(window.location.search);
      if (currentParams.has('from')) {
        currentParams.delete('from');
        const search = currentParams.toString();
        navigate(`${window.location.pathname}${search ? `?${search}` : ''}`, { replace: true });
      }
    };

    window.addEventListener('message', handleExtensionMessage);
    return () => window.removeEventListener('message', handleExtensionMessage);
  }, [navigate, applyToComposer]);

  useEffect(() => {
    void consumePwaShareHandoff().then((shared) => {
      if (shared) applyToComposer(shared);
    });
  }, [applyToComposer]);

  useEffect(() => {
    // If we're coming from dashboard with an initial message, definitely don't auto-jump
    const state = location.state as AssistantNavigationState | null;
    const hasInitialSend = state && (state.initialMessage !== undefined || (state.attachedImages && state.attachedImages.length > 0));
    const hasDraft = state && (
      state.draftMessage !== undefined
      || (state.draftBoundContexts && state.draftBoundContexts.length > 0)
      || (state.draftAttachedImages && state.draftAttachedImages.length > 0)
    );
    if (hasInitialSend || hasDraft) {
      initializedRef.current = true;
      return;
    }

    if (!initializedRef.current && conversations.length > 0) {
      initializedRef.current = true;
      const lastId = localStorage.getItem('assistant_last_conversation');
      const targetId = conversations.find((c) => c.id === lastId)?.id;
      if (targetId && !activeConversationId) {
        navigate(`/assistant/${targetId}`, { replace: true });
      }
    }
  }, [conversations, activeConversationId, navigate, location.state]);

  // Letting go of a conversation lets go of its stream, never of its turn: the
  // loop carries on server-side and is picked back up on the next visit.
  // A stream started for the conversation we just moved *to* is kept — sending
  // the first message of a new chat navigates to it while the turn is opening.
  useEffect(() => () => {
    const streaming = streamingConversationRef.current;
    if (streaming && streaming !== activeConversationIdRef.current) {
      turnAbortRef.current?.abort();
    }
  }, [activeConversationId]);

  /**
   * Ask the server what this conversation is doing and fall back in step with
   * it. Used when the tab comes back from the background or the network
   * returns — a streaming fetch dies there without an error we ever see.
   */
  const resyncConversation = useCallback(async (conversationId: string) => {
    if (streamingConversationRef.current || isSendingRef.current) return;
    try {
      const data = await fetchAssistantConversation(conversationId);
      if (activeConversationIdRef.current !== conversationId) return;
      if (streamingConversationRef.current || isSendingRef.current) return;
      setMessages(data.messages);
      setResources(data.resources);
      setJobBatches(data.jobBatches);
      setMultiAgentRuns(data.multiAgentRuns);
      setBlackboardEntries(data.blackboardEntries);
      setPendingConfirmation(data.pendingConfirmation);
      setPendingConfirmations(data.pendingConfirmations);
      if (data.activeTurn) void attachToActiveTurn(conversationId, data.activeTurn);
    } catch {
      // Offline or a hiccup — keep what is on screen and try again on the next wake.
    }
  }, [attachToActiveTurn]);

  useEffect(() => {
    if (!activeConversationId) return;
    const resync = () => {
      if (document.visibilityState !== 'visible') return;
      void resyncConversation(activeConversationId);
    };
    window.addEventListener('focus', resync);
    window.addEventListener('online', resync);
    document.addEventListener('visibilitychange', resync);
    return () => {
      window.removeEventListener('focus', resync);
      window.removeEventListener('online', resync);
      document.removeEventListener('visibilitychange', resync);
    };
  }, [activeConversationId, resyncConversation]);

  // Live updates for generation batches started in this conversation.
  useLiveRefresh(
    (event) =>
      event.resource === 'generation_batch'
      && (!event.conversationId || event.conversationId === activeConversationId),
    async () => {
      if (!activeConversationId) return;
      const data = await fetchAssistantConversationBatches(activeConversationId);
      if (activeConversationIdRef.current === activeConversationId) {
        setJobBatches(data.batches);
      }
    },
    { enabled: Boolean(activeConversationId), minIntervalMs: 800 },
  );

  // When a batch completes and wakes this conversation up server-side,
  // reattach to the newly started turn immediately.
  useLiveRefresh(
    (event) =>
      event.resource === 'assistant'
      && (!event.conversationId || event.conversationId === activeConversationId),
    async () => {
      if (!activeConversationId) return;
      await resyncConversation(activeConversationId);
    },
    { enabled: Boolean(activeConversationId), minIntervalMs: 500 },
  );

  useEffect(() => {
    if (activeConversationId) {
      localStorage.setItem('assistant_last_conversation', activeConversationId);
      // A chat this page just created holds its first message optimistically
      // until the turn settles. Loading it now — or again when the providers
      // arrive and `loadConversation` changes — would swap in a transcript
      // that doesn't have that message yet.
      if (justCreatedIdRef.current === activeConversationId) return;
      justCreatedIdRef.current = null;
      loadConversation(activeConversationId);
    } else {
      justCreatedIdRef.current = null;
      setMessages([]);
      setResources([]);
      setJobBatches([]);
      setMultiAgentRuns([]);
      setBlackboardEntries([]);
      setPendingConfirmation(null);
      setPendingConfirmations([]);
      setInspectedAgentId(null);
      setInspectedCoordinatorRunId(null);
      setInspectedBlackboardRunId(null);
      setLiveSteps([]);
      setLiveTrackerSteps(null);
    }
  }, [activeConversationId, loadConversation]);

  // ─── Auto-scroll ───
  // Follow new content only while the reader is at the bottom. A transcript
  // refetch (window focus, live updates) must not yank someone reading
  // history back down. Scrolling up stops following; returning near the
  // bottom, sending a message, or opening another chat resumes it. Only
  // upward movement counts, so our own smooth scroll never cancels itself.
  const followBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const handleChatScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
    if (nearBottom) followBottomRef.current = true;
    else if (el.scrollTop < lastScrollTopRef.current) followBottomRef.current = false;
    lastScrollTopRef.current = el.scrollTop;
  }, []);
  useEffect(() => {
    followBottomRef.current = true;
  }, [activeConversationId]);
  useEffect(() => {
    if (!followBottomRef.current) return;
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isSending, liveTrackerSteps]);

  // ─── Available text models for the selected provider ───
  const selectedProvider = providers.find((p) => p.id === selectedProviderId);
  const availableModels = selectedProvider
    ? getEnabledTextModelsForProvider(selectedProvider)
    : [];
  const contextUsageTokens = messages.reduce((latest, message) => {
    if (message.role === 'assistant' && typeof message.inputTokens === 'number') {
      return message.inputTokens;
    }
    return latest;
  }, 0);
  const conversationUsage = useMemo<ConversationUsage | null>(() => {
    const replies = messages.filter((m) => m.role === 'assistant' && (typeof m.inputTokens === 'number' || typeof m.outputTokens === 'number'));
    if (replies.length === 0) return null;
    const last = replies[replies.length - 1];
    return {
      replies: replies.length,
      totalInputTokens: replies.reduce((sum, m) => sum + (m.inputTokens ?? 0), 0),
      totalOutputTokens: replies.reduce((sum, m) => sum + (m.outputTokens ?? 0), 0),
      lastInputTokens: last.inputTokens,
      lastOutputTokens: last.outputTokens,
    };
  }, [messages]);

  // ─── New conversation (handled implicitly in send) ───
  const handleNewConversationClick = () => {
    navigate('/assistant');
  };

  // ─── Send message ───
  const handleSend = async (text: string, contexts: BoundContext[], images: AttachedImage[], overrideProviderId?: string, overrideModelId?: string, modes?: SendModes) => {
    let remainingText = text.trim();
    let triggeredMultiAgentByCommand = false;
    let triggeredSearchByCommand = false;
    while (true) {
      const match = remainingText.match(/^\/(agents|search)(?:\s+([\s\S]*))?$/i);
      if (!match) break;
      const cmd = match[1].toLowerCase();
      if (cmd === 'agents') triggeredMultiAgentByCommand = true;
      else if (cmd === 'search') triggeredSearchByCommand = true;
      remainingText = (match[2] ?? '').trim();
    }
    const trimmedText = remainingText;
    if ((triggeredMultiAgentByCommand || triggeredSearchByCommand) && !trimmedText && contexts.length === 0 && images.length === 0) {
      if (triggeredMultiAgentByCommand) {
        handleToggleMultiAgentMode(true);
        toast.success(t('v2.assistant.multiAgent.commandEnabled', 'Multi-agent mode on — enter your task or prefix any message with /agents.'));
      }
      if (triggeredSearchByCommand) {
        handleToggleWebSearchMode(true);
        toast.success(t('v2.assistant.webSearch.commandEnabled', 'Web Search enabled — ask a question or prefix any message with /search.'));
      }
      return;
    }
    if ((!trimmedText && contexts.length === 0 && images.length === 0) || isSending) return;

    const useMultiAgentForTurn = (modes?.multiAgent ?? multiAgentMode) || triggeredMultiAgentByCommand;
    const useWebSearchForTurn = (modes?.webSearch ?? webSearchMode) || triggeredSearchByCommand;

    let finalContent = trimmedText;
    // Embed images as [IMAGE_ATTACHMENTS] block at the start
    if (images.length > 0) {
      const imageBlock = `[IMAGE_ATTACHMENTS]\n${images.map((img) => img.base64).join('\n')}\n[/IMAGE_ATTACHMENTS]`;
      finalContent = imageBlock + (finalContent ? `\n${finalContent}` : '');
    }
    if (contexts.length > 0) {
      const contextStr = contexts.map(b => `- ${BOUND_CONTEXT_LABELS[b.type] ?? 'Library'}: "${b.name}" (ID: ${b.id}${b.subType ? `, Type: ${b.subType}` : ''})`).join('\n');
      finalContent = finalContent ? `${finalContent}\n\n<bound_context>\n${contextStr}\n</bound_context>` : `<bound_context>\n${contextStr}\n</bound_context>`;
    }

    const pId = overrideProviderId ?? selectedProviderId;
    const mId = overrideModelId ?? selectedModelId;

    if (!activeConversationId) {
      if (!pId || !mId) {
        toast.error(t('assistant.noProvider'));
        return;
      }
    }

    setIsSending(true);
    setCurrentThinkingTitle('');
    setCurrentToolTitle('');
    setPendingConfirmation(null);
    setLiveTrackerSteps(null);

    let currentConversationId = activeConversationId;

    if (!currentConversationId) {
      try {
        const newConv = await createAssistantConversation({
          providerId: pId!,
          modelConfigId: mId!,
          autoMode: modes?.autoMode ?? autoMode,
        });
        setConversations((prev) => [newConv.conversation, ...prev]);
        currentConversationId = newConv.conversation.id;
        justCreatedIdRef.current = currentConversationId;
        navigate(`/assistant/${currentConversationId}`, { replace: true });
        setPendingConfirmation(null);
      } catch (e) {
        toast.error((e as Error)?.message || 'Failed to create conversation');
        setIsSending(false);
        return;
      }
    }

    // Optimistically add user message
    const optimisticUserMsg: AssistantMessage = {
      id: `temp-${Date.now()}`,
      conversationId: currentConversationId,
      role: 'user',
      content: finalContent,
      toolCalls: null,
      toolCallId: null,
      toolName: null,
      toolArgsJson: null,
      toolResultJson: null,
      status: null,
      stopReason: null,
      inputTokens: null,
      outputTokens: null,
      errorText: null,
      createdAt: Date.now(),
    };
    followBottomRef.current = true;
    setMessages((prev) => [...prev, optimisticUserMsg]);

    turnSeqRef.current = 0;
    setLiveSteps([]);

    try {
      const outcome = await consumeTurn(currentConversationId, (signal) =>
        sendAssistantMessage(
          currentConversationId!,
          finalContent,
          handleTurnStatusEvent,
          signal,
          { multiAgentMode: useMultiAgentForTurn, webSearch: useWebSearchForTurn, workerProviderId, workerModelId },
        ));
      if (outcome.status === 'abandoned') return;
      // Reload full message list for consistency
      await settleAfterTurn(currentConversationId, outcome.result);

      // AI-Title: if this was the first user message, summarize title using LLM
      // Do this asynchronously to avoid blocking the isSending state (which would keep the Thinking indicator visible)
      if (!activeConversationId || conversations.find((c) => c.id === currentConversationId)?.title === 'New chat') {
        summarizeAssistantConversationTitle(currentConversationId)
          .then(({ title }) => {
            setConversations((prev) => prev.map((c) => (c.id === currentConversationId ? { ...c, title } : c)));
          })
          .catch(() => {
            // fallback to simple truncation if AI summarization fails
            const title = text.length > 50 ? text.slice(0, 47) + '...' : text;
            updateAssistantConversation(currentConversationId, { title }).catch(() => {});
            setConversations((prev) => prev.map((c) => (c.id === currentConversationId ? { ...c, title } : c)));
          });
      }

      // Bump conversation to top
      loadConversations();
    } catch (e) {
      if (e instanceof AssistantTurnDisconnectedError) {
        // The message was accepted and the turn is still running — the only
        // thing lost is our view of it, so show what the server has.
        await handleLostTurn(currentConversationId!);
        return;
      }
      // Remove optimistic message on error
      setMessages((prev) => prev.filter((m) => m.id !== optimisticUserMsg.id));
      if (e instanceof AssistantTurnBusyError) {
        // Another tab (or this one before a reload) is still driving a turn in
        // this conversation. Nothing was sent — follow that turn instead of
        // stacking a second one on top of it.
        toast.error(t('assistant.turnBusy', 'The assistant is still working in this chat — nothing was sent.'));
        void attachToActiveTurn(currentConversationId!, e.activeTurn);
        return;
      }
      toast.error((e as Error)?.message || 'Failed to send message');
      // A tool may have landed before the turn failed — keep the sidebar honest.
      if (currentConversationId) refreshResources(currentConversationId);
    } finally {
      releaseTurnIndicator();
    }
  };

  // ─── Stop the running turn ───
  // Only asks the server to stop. The stream that is following the turn stays
  // open and settles the transcript when the turn reports `stopped`.
  const handleStop = async () => {
    const conversationId = streamingConversationRef.current ?? activeConversationId;
    if (!conversationId || isStopping) return;
    setIsStopping(true);
    try {
      const { stopping } = await cancelAssistantTurn(conversationId);
      // Nothing was running: the turn ended (or has yet to start) on its own.
      if (!stopping) setIsStopping(false);
    } catch (e) {
      setIsStopping(false);
      toast.error((e as Error)?.message || t('assistant.stopFailed', 'Could not stop the assistant.'));
    }
  };

  // ─── Confirmation handling ───
  const handleConfirmation = async (
    decision: 'confirm' | 'confirm_tool' | 'cancel',
    confirmation: AssistantPendingConfirmation | null = pendingConfirmation,
  ) => {
    if (!activeConversationId || !confirmation || isSending) return;
    const activeConfirmation = confirmation;
    setPendingConfirmation(null);
    setIsSending(true);
    setCurrentThinkingTitle('');
    setCurrentToolTitle('');
    turnSeqRef.current = 0;

    try {
      const outcome = await consumeTurn(activeConversationId, (signal) =>
        confirmAssistantTool(
          activeConversationId,
          activeConfirmation.id,
          decision,
          handleTurnStatusEvent,
          signal,
          { multiAgentMode, webSearch: webSearchMode, workerProviderId, workerModelId },
        ));
      if (outcome.status === 'abandoned') return;
      await settleAfterTurn(activeConversationId, outcome.result);

      if (decision === 'confirm_tool') {
        toast.success(
          t('assistant.toolApprovalEnabled', {
            defaultValue: 'Future {{tool}} actions in this conversation will auto-approve for this session.',
            tool: formatToolTitle(activeConfirmation.toolName),
          }),
        );
      }
      loadConversations();
    } catch (e) {
      if (e instanceof AssistantTurnDisconnectedError) {
        await handleLostTurn(activeConversationId);
        return;
      }
      if (e instanceof AssistantTurnBusyError) {
        toast.error(t('assistant.turnBusy', 'The assistant is still working in this chat — nothing was sent.'));
        void attachToActiveTurn(activeConversationId, e.activeTurn);
        return;
      }
      toast.error((e as Error)?.message || 'Failed to process confirmation');
      setPendingConfirmation(activeConfirmation);
      if (activeConversationId) refreshResources(activeConversationId);
    } finally {
      releaseTurnIndicator();
    }
  };

  // ─── Answering the assistant's questions (ask_user) ───
  const handleAnswerQuestions = async (toolCallId: string, reply: QuestionReply) => {
    if (!activeConversationId || isSending) return;
    const conversationId = activeConversationId;
    setIsSending(true);
    setCurrentThinkingTitle('');
    setCurrentToolTitle('');
    turnSeqRef.current = 0;
    setLiveSteps([]);

    try {
      const outcome = await consumeTurn(conversationId, (signal) =>
        answerAssistantQuestions(
          conversationId,
          toolCallId,
          reply,
          handleTurnStatusEvent,
          signal,
          { multiAgentMode, webSearch: webSearchMode, workerProviderId, workerModelId },
        ));
      if (outcome.status === 'abandoned') return;
      await settleAfterTurn(conversationId, outcome.result);
      loadConversations();
    } catch (e) {
      if (e instanceof AssistantTurnDisconnectedError) {
        await handleLostTurn(conversationId);
        return;
      }
      if (e instanceof AssistantTurnBusyError) {
        toast.error(t('assistant.turnBusy', 'The assistant is still working in this chat — nothing was sent.'));
        void attachToActiveTurn(conversationId, e.activeTurn);
        return;
      }
      toast.error((e as Error)?.message || t('v2.assistant.question.failed', 'Could not send your answers.'));
      await settleAfterTurn(conversationId, null).catch(() => {});
    } finally {
      releaseTurnIndicator();
    }
  };

  // ─── Per-worker & batched confirmations from the Agent Side Panel ───
  // Resuming a worker is a turn of the conversation: followed live, stoppable,
  // and settled on the transcript like any other.
  const handleConfirmBatch = async (
    confirmationIds: string[],
    decision: 'confirm' | 'confirm_tool' | 'cancel',
  ) => {
    if (!activeConversationId || confirmationIds.length === 0 || isSending) return;
    const conversationId = activeConversationId;
    setIsSending(true);
    setCurrentThinkingTitle('');
    setCurrentToolTitle('');
    turnSeqRef.current = 0;

    try {
      const outcome = await consumeTurn(conversationId, (signal) =>
        confirmAssistantToolsBatch(
          conversationId,
          confirmationIds,
          decision,
          handleTurnStatusEvent,
          signal,
          { multiAgentMode, webSearch: webSearchMode, workerProviderId, workerModelId },
        ));
      if (outcome.status === 'abandoned') return;
      await settleAfterTurn(conversationId, outcome.result);
      loadConversations();
    } catch (e) {
      if (e instanceof AssistantTurnDisconnectedError) {
        await handleLostTurn(conversationId);
        return;
      }
      if (e instanceof AssistantTurnBusyError) {
        toast.error(t('assistant.turnBusy', 'The assistant is still working in this chat — nothing was sent.'));
        void attachToActiveTurn(conversationId, e.activeTurn);
        return;
      }
      toast.error((e as Error)?.message || 'Failed to process confirmations');
      await settleAfterTurn(conversationId, null).catch(() => {});
    } finally {
      releaseTurnIndicator();
    }
  };

  const handleConfirmSingle = async (
    confirmation: AssistantPendingConfirmation,
    decision: 'confirm' | 'confirm_tool' | 'cancel',
  ) => {
    if (!confirmation.agentId) {
      await handleConfirmation(decision, confirmation);
      return;
    }
    await handleConfirmBatch([confirmation.id], decision);
  };

  const handleConfirmAll = async (decision: 'confirm' | 'cancel') => {
    await handleConfirmBatch(pendingConfirmations.map((c) => c.id), decision);
  };

  const handleInsertComposerText = (text: string) => {
    if (composerHandleRef.current) {
      composerHandleRef.current.insertText(text);
    } else {
      setComposerDraft((current) => ({
        inputText: current.inputText ? `${current.inputText}\n\n${text}` : text,
        boundContexts: current.boundContexts,
        attachedImages: current.attachedImages,
        key: current.key + 1,
      }));
    }
  };

  // ─── Conversation resources ───
  const refreshResources = useCallback(async (conversationId: string) => {
    try {
      const data = await fetchAssistantConversationResources(conversationId);
      setResources(data.resources);
    } catch {
      // Non-critical: the sidebar keeps whatever it already has.
    }
  }, []);

  /** Drop a resource into the composer as a bound context, same as typing `@`. */
  const handleToggleBatchAutoResume = async (batchId: string, autoResume: boolean) => {
    setJobBatches((prev) => prev.map((b) => (b.batchId === batchId ? { ...b, autoResume } : b)));
    try {
      const { batch } = await updateAssistantBatchAutoResume(batchId, autoResume);
      setJobBatches((prev) => prev.map((b) => (b.batchId === batchId ? { ...b, autoResume: batch.autoResume } : b)));
    } catch (e) {
      setJobBatches((prev) => prev.map((b) => (b.batchId === batchId ? { ...b, autoResume: !autoResume } : b)));
      toast.error((e as Error)?.message || 'Failed to update generation batch');
    }
  };

  const handleMentionResource = (resource: AssistantConversationResource) => {
    const contextType = resource.entityType as BoundContext['type'];
    composerHandleRef.current?.addBoundContext({
      id: resource.entityId,
      name: resource.name || resource.entityId,
      type: contextType,
      subType: resource.subType || undefined,
    });
    if (window.innerWidth < 1200) setRightPanelOpen(false);
  };

  const handleRemoveResource = async (resource: AssistantConversationResource) => {
    if (!activeConversationId) return;
    const previous = resources;
    setResources((current) => current.filter((entry) => entry.id !== resource.id));
    try {
      await deleteAssistantConversationResource(activeConversationId, resource.id);
    } catch (e) {
      setResources(previous);
      toast.error((e as Error)?.message || 'Failed to remove resource');
    }
  };

  // ─── Delete conversation ───
  const handleDeleteConversation = async (id: string) => {
    try {
      await deleteAssistantConversation(id);
      setConversations((prev) => prev.filter((c) => c.id !== id));
      if (activeConversationId === id) {
        navigate('/assistant');
        setMessages([]);
        setResources([]);
      setJobBatches([]);
        setPendingConfirmation(null);
      }
      toast.success('Conversation deleted');
    } catch (e) {
      toast.error((e as Error)?.message || 'Failed to delete conversation');
    }
    setDeleteTarget(null);
  };

  // ─── Edit message ───
  const handleEditSubmit = async (messageId: string) => {
    const text = editingMessageContent.trim();
    if (!text || !activeConversationId || isSending) return;

    setIsSending(true);
    setEditingMessageId(null);
    setCurrentThinkingTitle('');
    setCurrentToolTitle('');
    setPendingConfirmation(null);
    setLiveTrackerSteps(null);

    const msgIndex = messages.findIndex(m => m.id === messageId);
    if (msgIndex !== -1) {
       const priorMessages = messages.slice(0, msgIndex);
       const optimisticMsg: AssistantMessage = {
          ...messages[msgIndex],
          content: text
       };
       followBottomRef.current = true;
      setMessages([...priorMessages, optimisticMsg]);
    }

    turnSeqRef.current = 0;

    try {
      const outcome = await consumeTurn(activeConversationId, (signal) =>
        editAssistantMessage(
          activeConversationId,
          messageId,
          text,
          handleTurnStatusEvent,
          signal,
          { multiAgentMode, webSearch: webSearchMode, workerProviderId, workerModelId },
        ));
      if (outcome.status === 'abandoned') return;
      await settleAfterTurn(activeConversationId, outcome.result);

      loadConversations();
    } catch (e) {
      if (e instanceof AssistantTurnDisconnectedError) {
        await handleLostTurn(activeConversationId);
        return;
      }
      if (e instanceof AssistantTurnBusyError) {
        toast.error(t('assistant.turnBusy', 'The assistant is still working in this chat — nothing was sent.'));
        void attachToActiveTurn(activeConversationId, e.activeTurn);
        return;
      }
      toast.error((e as Error)?.message || 'Failed to edit message');
      if (activeConversationId) refreshResources(activeConversationId);
    } finally {
      releaseTurnIndicator();
    }
  };


  // ─── Render helpers ───
  const toolMessagesByCallId = useMemo(() => {
    const byId = new Map<string, AssistantMessage>();
    for (const entry of messages) {
      if (entry.role === 'tool' && entry.toolCallId) byId.set(entry.toolCallId, entry);
    }
    return byId;
  }, [messages]);

  /** The `ask_user` call the latest turn stopped on, while it waits for answers. */
  const pendingQuestion = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.role === 'user') return null;
      if (message.role !== 'assistant' || message.status !== 'awaiting_input') continue;
      const call = (message.toolCalls ?? []).find((c) => c.name === ASSISTANT_ASK_USER_TOOL);
      if (!call || toolMessagesByCallId.has(call.id)) return null;
      const questions = questionsFromArgs(call.arguments);
      return questions.length > 0 ? { toolCallId: call.id, questions } : null;
    }
    return null;
  }, [messages, toolMessagesByCallId]);

  /** Latest persisted `update_steps` list in the current (last) turn segment. */
  const activeTurnPersistedSteps = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.role === 'user') return null;
      if (message.role !== 'assistant') continue;
      const calls = message.toolCalls ?? [];
      for (let j = calls.length - 1; j >= 0; j--) {
        if (calls[j].name !== ASSISTANT_UPDATE_STEPS_TOOL) continue;
        const steps = stepsFromArgs(calls[j].arguments);
        if (steps.length > 0) return steps;
      }
    }
    return null;
  }, [messages]);

  const activeTrackerSteps = liveTrackerSteps ?? activeTurnPersistedSteps;

  const multiAgentRunById = useMemo(() => {
    const map = new Map<string, AssistantMultiAgentRun>();
    for (const run of multiAgentRuns) map.set(run.id, run);
    return map;
  }, [multiAgentRuns]);

  const extractMultiAgentRunId = (message: AssistantMessage): string | null => {
    if (message.toolResultJson && typeof message.toolResultJson === 'object') {
      const id = (message.toolResultJson as Record<string, unknown>).multiAgentRunId;
      if (typeof id === 'string') return id;
    }
    try {
      const parsed = JSON.parse(unwrapToolResult(message.content));
      if (parsed && typeof parsed.multiAgentRunId === 'string') return parsed.multiAgentRunId;
    } catch {
      // ignore
    }
    return null;
  };

  /**
   * The tools one stretch of the turn ran, folded into a single row that opens
   * onto each call's arguments and result. Calls with an MCP App view show it
   * below the row, open, the way an MCP client shows them.
   */
  const renderToolGroup = (key: string, calls: { call: AssistantToolCallData; message: AssistantMessage }[]) => {
    const errors = calls.filter(({ message }) => message.status === 'error').length;
    const label = calls.length === 1
      ? formatToolTitle(calls[0].call.name)
      : t('v2.assistant.toolsUsed', { count: calls.length, defaultValue: `Used ${calls.length} tools` });
    const views = activeConversationId
      ? calls.filter(({ call, message }) => appViews[call.name] && message.status !== 'error')
      : [];
    const inlineRuns: AssistantMultiAgentRun[] = [];
    const seenRunIds = new Set<string>();
    for (const { call, message } of calls) {
      if (call.name !== 'spawn_workers' || message.status === 'error') continue;
      const runId = extractMultiAgentRunId(message);
      if (runId && !seenRunIds.has(runId)) {
        const run = multiAgentRunById.get(runId);
        if (run) {
          seenRunIds.add(runId);
          inlineRuns.push(run);
        }
      }
    }
    return (
      <div key={key} className="v2-chat-steps">
        <details className="v2-chat-steps__group" data-error={errors > 0 ? '' : undefined}>
          <summary className="m3-focus-ring">
            <Icon name={errors > 0 ? 'error' : 'build'} size={18} />
            <span className="v2-ellipsis">{label}</span>
            <Icon name="chevron_right" size={18} className="v2-chat-steps__chevron" />
          </summary>
          <div className="v2-chat-steps__list">
            {calls.map(({ call, message }) => {
              const isError = message.status === 'error';
              const resultData = message.toolResultJson != null ? message.toolResultJson : unwrapToolResult(message.content);
              return (
                <details key={call.id} className="v2-chat-tool" data-error={isError ? '' : undefined}>
                  <summary className="m3-focus-ring">
                    <Icon name={isError ? 'error' : 'check_circle'} size={16} />
                    <span className="v2-ellipsis">{formatToolTitle(call.name)}</span>
                  </summary>
                  <div className="v2-chat-tool__body">
                    {prettyToolData(message.toolArgsJson) && (
                      <div>
                        <Text variant="label-small" className="v2-chat-tool__label">{t('v2.assistant.toolArguments', 'Arguments')}</Text>
                        <JsonView data={message.toolArgsJson} />
                      </div>
                    )}
                    {prettyToolData(resultData) && (
                      <div>
                        <Text variant="label-small" className="v2-chat-tool__label">{t('v2.assistant.toolResult', 'Result')}</Text>
                        <JsonView data={resultData} />
                      </div>
                    )}
                  </div>
                </details>
              );
            })}
          </div>
        </details>
        {inlineRuns.map((run) => (
          <MultiAgentRunCard
            key={run.id}
            run={run}
            coordinatorModelLabel={availableModels.find((m) => m.id === selectedModelId)?.name}
            liveAgentActivity={liveAgentActivity}
            blackboardEntries={blackboardEntries}
            onSelectAgent={handleOpenWorkerInspector}
            onSelectCoordinator={(r) => setInspectedCoordinatorRunId(r.id)}
            onSelectBlackboard={(r) => setInspectedBlackboardRunId(r.id)}
          />
        ))}
        {views.map(({ call }) => (
          <McpAppFrame
            key={call.id}
            conversationId={activeConversationId!}
            toolCallId={call.id}
            resourceUri={appViews[call.name]}
          />
        ))}
      </div>
    );
  };

  /** Messages in order, with each run of tool calls between two replies folded into one group. */
function parseBatchCompletedNotice(content: string): {
  projectName: string;
  completed: number;
  failed: number;
  total: number;
} | null {
  if (!content.startsWith('[Generation Batch Completed]')) return null;
  const projectMatch = content.match(/for project "([^"]+)"/);
  const summaryMatch = content.match(/Summary:\s*(\d+)\s*completed,\s*(\d+)\s*failed\s*\(out of\s*(\d+)\s*started\)/);
  if (!projectMatch || !summaryMatch) {
    return { projectName: '', completed: 0, failed: 0, total: 0 };
  }
  return {
    projectName: projectMatch[1],
    completed: Number(summaryMatch[1]),
    failed: Number(summaryMatch[2]),
    total: Number(summaryMatch[3]),
  };
}

  const renderThread = (visible: AssistantMessage[]) => {
    const out: ReactNode[] = [];
    let group: { call: AssistantToolCallData; message: AssistantMessage }[] = [];
    const flush = () => {
      if (group.length === 0) return;
      out.push(renderToolGroup(`tools-${group[0].call.id}`, group));
      group = [];
    };
    for (const msg of visible) {
      if (msg.role === 'user') {
        flush();
        const batchNotice = parseBatchCompletedNotice(msg.content);
        if (batchNotice) {
          out.push(
            <div key={msg.id} className="v2-chat-system-event" role="status">
              <span className="v2-chat-system-event__pill">
                <Icon name="auto_awesome" size={14} />
                <span>
                  {batchNotice.projectName
                    ? t('v2.assistant.batchCompletedEvent', {
                        project: batchNotice.projectName,
                        completed: batchNotice.completed,
                        total: batchNotice.total,
                        defaultValue: 'Generation finished · {{project}} ({{completed}}/{{total}})',
                      })
                    : t('v2.assistant.batchCompletedEventFallback', 'Generation batch finished — resuming chat')}
                </span>
              </span>
            </div>,
          );
          continue;
        }
        out.push(<div key={msg.id}>{renderUserMessage(msg)}</div>);
        continue;
      }
      if (msg.role !== 'assistant') continue;
      if (hasRenderableAssistantContent(msg)) {
        flush();
        out.push(<div key={msg.id}>{renderAssistantMessage(msg)}</div>);
      }
      for (const call of msg.toolCalls ?? []) {
        // Step tracker is shown only while the current turn is running or waiting on user action,
        // and dismissed automatically once the turn completes.
        if (call.name === ASSISTANT_UPDATE_STEPS_TOOL) continue;
        const message = toolMessagesByCallId.get(call.id);
        if (call.name === ASSISTANT_ASK_USER_TOOL) {
          // Open questions wait in the composer; answered ones read as a Q&A.
          if (!message) continue;
          flush();
          out.push(
            <QuestionSummary
              key={`question-${call.id}`}
              questions={questionsFromArgs(call.arguments)}
              result={message.toolResultJson ?? unwrapToolResult(message.content)}
            />,
          );
          continue;
        }
        if (message) group.push({ call, message });
      }
    }
    flush();
    return out;
  };

  const renderConfirmationCard = () => {
    if (!pendingConfirmation) return null;
    const proposalSummary = summarizePendingConfirmation(pendingConfirmation);
    return (
      <section className="v2-chat-confirm" role="alert">
        <div className="v2-chat-confirm__head">
          <Icon name="warning" size={20} />
          <Text variant="title-small">{t('assistant.confirmAction')}</Text>
        </div>
        {proposalSummary && (
          <div className="v2-chat-confirm__summary">
            <Text variant="label-small" className="text-on-surface-variant">{t('v2.assistant.proposedChange', 'Proposed change')}</Text>
            <Text variant="body-medium">{proposalSummary}</Text>
          </div>
        )}
        {pendingConfirmation.toolArgsJson && <JsonView className="v2-chat-confirm__args" data={pendingConfirmation.toolArgsJson} />}
        <div className="v2-chat-confirm__actions">
          <Button variant="filled" size="sm" icon="check" disabled={isSending} onClick={() => handleConfirmation('confirm')}>
            {t('assistant.confirm')}
          </Button>
          <Button variant="tonal" size="sm" icon="done_all" disabled={isSending} onClick={() => handleConfirmation('confirm_tool')}>
            {t('assistant.confirmTool', 'Approve this tool in this session')}
          </Button>
          <Button variant="text" size="sm" icon="close" disabled={isSending} onClick={() => handleConfirmation('cancel')}>
            {t('assistant.cancel')}
          </Button>
        </div>
      </section>
    );
  };

  const thoughtAccordion = (thoughtContent: string) => (
    <ChatThoughtAccordion className="v2-chat-thought" thought={thoughtContent} title={t('v2.assistant.thoughtProcess', 'Thought process')} />
  );

  const hasRenderableAssistantBubble = (msg: AssistantMessage) => {
    if (msg.role !== 'assistant') return false;
    const { thoughtContent, responseContent } = parseAssistantContent(msg.content);
    if (responseContent) return true;
    if (!thoughtContent && msg.content && msg.content.trim().length > 0) return true;
    return false;
  };

  const hasRenderableAssistantContent = (msg: AssistantMessage) => {
    if (msg.role !== 'assistant') return false;
    const { thoughtContent, responseContent } = parseAssistantContent(msg.content);
    if (thoughtContent || responseContent) return true;
    if (msg.content && msg.content.trim().length > 0) return true;
    return false;
  };

  const userMessageText = (content: string | null | undefined) => {
    const { textContent } = parseUserMessageImages(content);
    return textContent.replace(/<bound_context>[\s\S]*?<\/bound_context>/g, '').trim();
  };

  const copyText = (text: string | null | undefined) => {
    if (text) void copyToClipboard(text, t('v2.common.copied', { defaultValue: 'Copied to clipboard' }));
  };

  const renderUserMessage = (msg: AssistantMessage) => {
    if (editingMessageId === msg.id) {
      return (
        <div className="v2-chat-edit">
          <TextField
            multiline
            rows={3}
            autoFocus
            label={t('v2.assistant.edit', { defaultValue: 'Edit message' })}
            value={editingMessageContent}
            onChange={(e) => setEditingMessageContent(e.target.value)}
          />
          <div className="v2-chat-edit__actions">
            <Button variant="text" size="sm" onClick={() => { setEditingMessageId(null); setEditingMessageContent(''); }}>
              {t('assistant.cancel', 'Cancel')}
            </Button>
            <Button variant="filled" size="sm" icon="send" disabled={isSending || !editingMessageContent.trim()} onClick={() => handleEditSubmit(msg.id)}>
              {t('v2.assistant.saveAndSubmit', 'Save & Submit')}
            </Button>
          </div>
        </div>
      );
    }

    const { textContent: rawText, images: msgImages } = parseUserMessageImages(msg.content);
    const boundContextMatch = rawText.match(/<bound_context>([\s\S]*?)<\/bound_context>/);
    const cleanContent = rawText.replace(/<bound_context>[\s\S]*?<\/bound_context>/g, '').trim();
    const contextLines = boundContextMatch ? boundContextMatch[1].trim().split('\n').filter((l) => l.trim().startsWith('-')) : [];

    return (
      <ChatMessage
        message={{ id: msg.id, role: 'user', content: cleanContent }}
        showAvatar={false}
        actions={
          <>
            <IconButton size="xs" icon="content_copy" label={t('v2.assistant.copy', { defaultValue: 'Copy text' })} tooltip onClick={() => copyText(userMessageText(msg.content))} />
            <IconButton
              size="xs"
              icon="edit"
              label={t('v2.assistant.edit', { defaultValue: 'Edit message' })}
              tooltip
              onClick={() => {
                setEditingMessageId(msg.id);
                setEditingMessageContent(userMessageText(msg.content));
              }}
            />
          </>
        }
      >
        <div className="v2-chat-user">
          {msgImages.length > 0 && (
            <div className="v2-chat-user__images">
              {msgImages.map((src, i) => (
                <button key={i} type="button" className="v2-chat-user__image m3-focus-ring" onClick={() => setLightboxImage(src)}>
                  <img src={src} alt={`Attached ${i + 1}`} />
                </button>
              ))}
            </div>
          )}
          {cleanContent && <Markdown className="v2-chat-markdown">{cleanContent}</Markdown>}
          {!cleanContent && contextLines.length === 0 && msgImages.length === 0 && (
            <Text variant="body-medium" className="v2-chat-user__muted">{t('v2.assistant.boundResourcesSent', 'Bound resources referenced.')}</Text>
          )}
          {contextLines.length > 0 && (
            <div className="v2-chat-ctx-list">
              {contextLines.map((line, i) => {
                const lineMatch = line.match(/- (Project|Library|Campaign|Post): "([^"]+)"/);
                if (!lineMatch) return null;
                const type = lineMatch[1] as BoundContextLabel;
                const name = lineMatch[2];
                const id = line.match(/ID: ([a-f0-9\-]+)/)?.[1] || '';
                const href = boundContextHref(type, id);
                const previewable = type === 'Project' || type === 'Library';
                return (
                  <span key={i} className="v2-chat-ctx">
                    <button
                      type="button"
                      className="v2-chat-ctx__main m3-focus-ring"
                      disabled={!previewable}
                      onClick={() => previewable && handleOpenPreview(type.toLowerCase() as 'project' | 'library', id)}
                    >
                      <Icon name={BOUND_CONTEXT_CHIP_ICONS[type]} size={14} />
                      <span className="v2-ellipsis">{name}</span>
                    </button>
                    {href && (
                      <Link to={href} className="v2-chat-ctx__open m3-focus-ring" title={`Open ${type}`} aria-label={`Open ${type}`}>
                        <Icon name="open_in_new" size={14} />
                      </Link>
                    )}
                  </span>
                );
              })}
            </div>
          )}
        </div>
      </ChatMessage>
    );
  };

  const formatMessageTime = (ts: number) => {
    const date = new Date(ts);
    const sameDay = date.toDateString() === new Date().toDateString();
    return date.toLocaleString(i18n.language, sameDay
      ? { hour: 'numeric', minute: '2-digit' }
      : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  };

  const renderAssistantMessage = (msg: AssistantMessage) => {
    const { thoughtContent, responseContent } = parseAssistantContent(msg.content);
    const hasReply = hasRenderableAssistantBubble(msg);
    const tokens = msg.inputTokens != null && msg.outputTokens != null ? `${msg.inputTokens}↑ ${msg.outputTokens}↓` : null;
    const meta = hasReply ? [formatMessageTime(msg.createdAt), tokens].filter(Boolean).join(' · ') : undefined;
    return (
      <ChatMessage
        className="v2-chat-reply"
        message={{
          id: msg.id,
          role: 'assistant',
          content: responseContent || '',
          timestamp: meta,
          status: msg.status === 'error' ? 'error' : 'sent',
        }}
        showAvatar={false}
        bubble={hasReply}
        before={thoughtContent && !responseContent ? thoughtAccordion(thoughtContent) : undefined}
        copyable={hasReply}
        onCopy={() => copyText(responseContent)}
      >
        {thoughtContent && responseContent && thoughtAccordion(thoughtContent)}
        {(responseContent || (!thoughtContent && msg.content)) && <Markdown className="v2-chat-markdown">{responseContent || msg.content || ''}</Markdown>}
      </ChatMessage>
    );
  };

  if (isLoading) {
    return <LoadingState minHeight={480} />;
  }

  const assistantTitle = activeConversationId
    ? conversations.find((c) => c.id === activeConversationId)?.title || t('assistant.title')
    : t('assistant.title');

  const settingsPath = activeConversationId
    ? `/assistant/settings?returnTo=/assistant/${activeConversationId}`
    : '/assistant/settings';

  const visibleMessages = messages.filter((m) => {
    if (m.role === 'system' || m.role === 'tool') return false;
    if (m.role === 'assistant') {
      const hasContent = hasRenderableAssistantContent(m);
      const hasTools = m.toolCalls && m.toolCalls.length > 0;
      if (!hasContent && !hasTools) return false;
    }
    return true;
  });

  const activeWorkersCount = multiAgentRuns[0]
    ? multiAgentRuns[0].agents.filter((a) => a.status === 'running' || a.status === 'queued').length
    : 0;
  const agentPanelBadgeCount = activeWorkersCount + pendingConfirmations.length;

  const handleOpenWorkerInspector = (agentId: string) => {
    setInspectedAgentId(agentId);
  };

  const headerActionButtons = (
    <>
      <IconButton
        icon="add_comment"
        label={t('assistant.newChat', 'New chat')}
        tooltip
        onClick={handleNewConversationClick}
      />
      <IconButton
        icon="history"
        label={t('v2.assistant.searchHistory', { defaultValue: 'Search chat history' })}
        tooltip
        onClick={() => setHistoryDialogOpen(true)}
      />
      <IconButton icon="tune" label={t('v2.assistant.chatSettings', { defaultValue: 'Chat settings' })} tooltip href={settingsPath} />
      <Badge
        value={agentPanelBadgeCount}
        invisible={agentPanelBadgeCount === 0}
        label={t('v2.assistant.agentPanel.activeBadge', { defaultValue: '{{count}} active', count: agentPanelBadgeCount })}
      >
        <IconButton
          icon={rightPanelOpen ? 'right_panel_close' : 'right_panel_open'}
          label={rightPanelOpen
            ? t('v2.assistant.agentPanel.collapse', { defaultValue: 'Collapse agent panel' })
            : t('v2.assistant.agentPanel.expand', { defaultValue: 'Expand agent panel' })}
          tooltip
          selected={rightPanelOpen}
          onClick={() => setRightPanelOpen(!rightPanelOpen)}
        />
      </Badge>
    </>
  );

  return (
    <div className="v2-chat" data-docked={docked && rightPanelOpen ? '' : undefined}>
      <div className="v2-chat__main">
        {topBarSlot ? (
          <TopBarActions>{headerActionButtons}</TopBarActions>
        ) : (
          <header className="v2-chat__header">
            <Text variant="title-large" className="v2-chat__title v2-ellipsis">{assistantTitle}</Text>
            <div className="v2-chat__header-actions">{headerActionButtons}</div>
          </header>
        )}

        {activeConversationId ? (
          <>
            <div className="v2-chat__scroll" onScroll={handleChatScroll}>
              <div className="v2-chat__thread">
                {renderThread(visibleMessages)}
                {multiAgentRuns[0]?.status === 'running' && (
                  <MultiAgentRunCard
                    run={multiAgentRuns[0]}
                    coordinatorModelLabel={availableModels.find((m) => m.id === selectedModelId)?.name}
                    liveAgentActivity={liveAgentActivity}
                    blackboardEntries={blackboardEntries}
                    onSelectAgent={handleOpenWorkerInspector}
                    onSelectCoordinator={(r) => setInspectedCoordinatorRunId(r.id)}
                    onSelectBlackboard={(r) => setInspectedBlackboardRunId(r.id)}
                  />
                )}
                {(isSending || Boolean(pendingConfirmation) || Boolean(pendingQuestion))
                  && activeTrackerSteps
                  && activeTrackerSteps.length > 0 && (
                    <StepTracker steps={activeTrackerSteps} active />
                )}
                {isSending && (
                  <div className="m3-chat-message-row v2-chat-working" data-role="assistant" aria-live="polite">
                    <LoadingIndicator size={36} className="v2-chat-working__indicator" aria-label={t('assistant.loading', 'Thinking...')} />
                    <Text variant="body-medium" className="v2-chat-working__label">
                      {isReconnecting
                        ? t('assistant.reconnecting', 'Reconnecting to the assistant...')
                        : isStopping
                          ? t('assistant.stopping', 'Stopping...')
                          : currentToolTitle || currentThinkingTitle || t('assistant.loading', 'Thinking...')}
                    </Text>
                  </div>
                )}
                {renderConfirmationCard()}
                <div ref={messagesEndRef} />
              </div>
            </div>
            <div className="v2-chat__composer" ref={composerDockRef}>
              <Composer
                composerRef={composerHandleRef}
                selectedProviderId={selectedProviderId}
                setSelectedProviderId={setSelectedProviderId}
                selectedModelId={selectedModelId}
                setSelectedModelId={setSelectedModelId}
                contextUsageTokens={contextUsageTokens}
                usage={conversationUsage}
                conversationId={activeConversationId}
                providers={providers}
                isSending={isSending}
                isStopping={isStopping}
                multiAgentMode={multiAgentMode}
                onToggleMultiAgentMode={handleToggleMultiAgentMode}
                webSearchMode={webSearchMode}
                onToggleWebSearchMode={handleToggleWebSearchMode}
                autoMode={autoMode}
                onChangeAutoMode={handleRequestAutoMode}
                onSend={handleSend}
                onStop={handleStop}
                placeholder={pendingQuestion && !isSending
                  ? t('v2.assistant.question.replyPlaceholder', 'Or reply in your own words…')
                  : undefined}
                header={pendingQuestion && !isSending ? (
                  <QuestionPanel
                    key={pendingQuestion.toolCallId}
                    questions={pendingQuestion.questions}
                    disabled={isSending}
                    onSubmit={(reply) => handleAnswerQuestions(pendingQuestion.toolCallId, reply)}
                  />
                ) : undefined}
              />
            </div>
          </>
        ) : (
          <div className="v2-chat__scroll v2-chat__hero">
            <AssistantHero
              key={`assistant-hero-${composerDraft.key}`}
              initialInputText={composerDraft.inputText}
              initialBoundContexts={composerDraft.boundContexts}
              initialAttachedImages={composerDraft.attachedImages}
              selectedProviderId={selectedProviderId}
              setSelectedProviderId={setSelectedProviderId}
              selectedModelId={selectedModelId}
              setSelectedModelId={setSelectedModelId}
              contextUsageTokens={contextUsageTokens}
              usage={conversationUsage}
              providers={providers}
              isSending={isSending}
              multiAgentMode={multiAgentMode}
              onToggleMultiAgentMode={handleToggleMultiAgentMode}
              webSearchMode={webSearchMode}
              onToggleWebSearchMode={handleToggleWebSearchMode}
              autoMode={autoMode}
              onChangeAutoMode={handleRequestAutoMode}
              onSend={handleSend}
              placeholder={t('assistant.typePlaceholder', 'Type a message...')}
            />
          </div>
        )}
      </div>

      <SideSheet
        open={rightPanelOpen}
        onClose={() => setRightPanelOpen(false)}
        modal={!docked}
        hideClose={docked}
        width={docked ? 304 : undefined}
        headline={docked ? undefined : t('v2.assistant.agentPanel.title', 'Agent panel')}
        aria-label={t('v2.assistant.agentPanel.title', 'Agent panel')}
        className="v2-chat__sheet v2-agent-sheet"
      >
        <AgentSidePanel
          conversationId={activeConversationId}
          providers={providers}
          selectedProviderId={selectedProviderId}
          selectedModelId={selectedModelId}
          contextUsageTokens={contextUsageTokens}
          multiAgentMode={multiAgentMode}
          onToggleMultiAgentMode={handleToggleMultiAgentMode}
          workerProviderId={workerProviderId}
          workerModelId={workerModelId}
          onChangeWorkerModel={handleChangeWorkerModel}
          multiAgentPresets={multiAgentPresets}
          isSending={isSending}
          currentThinkingTitle={currentThinkingTitle}
          currentToolTitle={currentToolTitle}
          liveSteps={liveSteps}
          liveAgentActivity={liveAgentActivity}
          multiAgentRuns={multiAgentRuns}
          blackboardEntries={blackboardEntries}
          jobBatches={jobBatches}
          resources={resources}
          pendingConfirmations={pendingConfirmations}
          appViews={appViews}
          inspectedAgentId={inspectedAgentId}
          onSelectAgent={setInspectedAgentId}
          inspectedCoordinatorRunId={inspectedCoordinatorRunId}
          onSelectCoordinatorRun={setInspectedCoordinatorRunId}
          inspectedBlackboardRunId={inspectedBlackboardRunId}
          onSelectBlackboardRun={setInspectedBlackboardRunId}
          onConfirmSingle={handleConfirmSingle}
          onConfirmAll={handleConfirmAll}
          onToggleBatchAutoResume={handleToggleBatchAutoResume}
          onMentionResource={handleMentionResource}
          onRemoveResource={handleRemoveResource}
          onBlackboardDeleted={(entryId) => setBlackboardEntries((prev) => prev.filter((e) => e.id !== entryId))}
          onInsertComposerText={handleInsertComposerText}
          onOpenApprovedToolsDialog={() => setApprovedToolsModalOpen(true)}
          autoMode={autoMode}
          onRequestAutoMode={handleRequestAutoMode}
          onNavigate={() => {
            if (!docked) setRightPanelOpen(false);
          }}
          settingsPath={settingsPath}
        />
      </SideSheet>

      <ChatHistoryDialog
        open={historyDialogOpen}
        activeConversationId={activeConversationId}
        onClose={() => setHistoryDialogOpen(false)}
        onNewChat={handleNewConversationClick}
        onRequestDelete={(id) => setDeleteTarget(id)}
        onConversationRenamed={(id, title) => {
          setConversations((prev) => prev.map((c) => (c.id === id ? { ...c, title } : c)));
        }}
      />

      <ProjectPreviewDialog project={previewProject} libraries={[]} onClose={() => setPreviewProject(null)} />

      <LibraryPreviewDialog
        library={previewLibrary}
        selectedTags={previewSelectedTags}
        onUpdateTags={setPreviewSelectedTags}
        tagMatchMode={previewTagMatchMode}
        onUpdateTagMatchMode={setPreviewTagMatchMode}
        onClose={() => {
          setPreviewLibrary(null);
          setPreviewSelectedTags([]);
          setPreviewTagMatchMode('or');
        }}
      />

      <ConfirmDialog
        open={!!deleteTarget}
        title={t('assistant.deleteConversation')}
        message={t('assistant.deleteConfirm')}
        confirmLabel={t('confirmModal.confirm')}
        tone="danger"
        icon="delete"
        onConfirm={() => deleteTarget && handleDeleteConversation(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
      />

      {autoModeConfirmDialog}

      <ApprovedToolsDialog open={approvedToolsModalOpen} conversationId={activeConversationId} onClose={() => setApprovedToolsModalOpen(false)} />

      {lightboxImage && <Lightbox images={[lightboxImage]} startIndex={0} onClose={() => setLightboxImage(null)} />}
    </div>
  );
}
