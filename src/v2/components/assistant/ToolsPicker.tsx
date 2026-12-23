import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchAssistantTools, type AssistantToolGroup, type AssistantToolMetadata } from '../../../api';
import {
  BottomSheet,
  Button,
  Checkbox,
  cx,
  Icon,
  LoadingIndicator,
  Portal,
  Text,
  useAnchorPosition,
  useLayer,
  useMediaQuery,
  useWindowSizeClass,
} from '../../../m3';
import { loadAssistantSettings, saveAssistantSettings } from '../../../lib/assistant-provider-settings';
import { uiLocale } from '../../lib/format';
import { ChoiceChips } from '../../ui/ChoiceChips';
import { SearchField } from '../../ui/SearchField';
import { useToast } from '../../ui/useToast';

/** Order the groups are listed in; `core` holds the locked tools and goes last. */
const GROUP_ORDER: AssistantToolGroup[] = ['libraries', 'projects', 'generation', 'campaigns', 'skills', 'memory', 'account', 'core'];
const GROUP_ICONS: Record<AssistantToolGroup, string> = {
  libraries: 'library_books',
  projects: 'photo_library',
  generation: 'auto_awesome',
  campaigns: 'campaign',
  skills: 'bolt',
  memory: 'neurology',
  account: 'account_circle',
  core: 'forum',
};
/** Waits this long after the last toggle before saving, so a burst of clicks is one request. */
const SAVE_DELAY_MS = 500;

type Preset = 'all' | 'read' | 'none' | 'custom';

let toolsCache: AssistantToolMetadata[] | null = null;
let toolsLoading: Promise<AssistantToolMetadata[]> | null = null;

/** The assistant's tools, fetched once per tab: the set only changes with a server release. */
function loadTools(): Promise<AssistantToolMetadata[]> {
  if (toolsCache) return Promise.resolve(toolsCache);
  toolsLoading ??= fetchAssistantTools()
    .then(({ tools }) => (toolsCache = tools))
    .finally(() => {
      toolsLoading = null;
    });
  return toolsLoading;
}

function sameSet(a: Set<string>, b: Set<string>) {
  return a.size === b.size && [...a].every((name) => b.has(name));
}

export type ToolChoice = ReturnType<typeof useToolChoice>;

/**
 * Which assistant tools are on: loaded from the account, changed locally at once and saved
 * shortly after the last change (and on unmount).
 */
export function useToolChoice() {
  const { t } = useTranslation();
  const toast = useToast();
  // Null until both the tool list and the account's choice are loaded: nothing can be changed before then.
  const [tools, setTools] = useState<AssistantToolMetadata[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [disabled, setDisabled] = useState<Set<string>>(new Set());
  const savedRef = useRef<Set<string>>(new Set());
  const pendingRef = useRef<Set<string> | null>(null);
  const timerRef = useRef<number | null>(null);
  const savingRef = useRef<Promise<unknown>>(Promise.resolve());
  const saveSeqRef = useRef(0);
  const savesInFlightRef = useRef(0);
  const mountedRef = useRef(true);

  const load = useCallback(() => {
    setLoadFailed(false);
    return Promise.all([loadTools(), loadAssistantSettings({ throwOnError: true })]).then(
      ([list, settings]) => {
        if (!mountedRef.current) return;
        const known = new Set(list.filter((tool) => !tool.locked).map((tool) => tool.name));
        const off = new Set(settings.disabledTools.filter((name) => known.has(name)));
        savedRef.current = off;
        setTools(list);
        setDisabled(off);
      },
      () => {
        if (mountedRef.current) setLoadFailed(true);
      },
    );
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
    };
  }, [load]);

  /**
   * Saves what is pending now. Returns a promise that settles once every save started so far
   * has, or null when nothing is pending or saving (so a caller can go on at once).
   */
  const flush = useCallback((): Promise<void> | null => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const next = pendingRef.current;
    pendingRef.current = null;
    if (next && !sameSet(next, savedRef.current)) {
      const previous = savedRef.current;
      const seq = ++saveSeqRef.current;
      savedRef.current = next;
      savesInFlightRef.current += 1;
      // One save at a time, in order, so a slow earlier save cannot land after a later one.
      savingRef.current = savingRef.current
        .then(() => saveAssistantSettings({ disabledTools: [...next] }))
        .catch((error) => {
          console.error('Failed to save assistant tools:', error);
          toast.error(t('v2.assistant.tools.saveFailed', 'Failed to save tool choices'));
          // Roll back only when no newer choice is pending or saving; that one wins otherwise.
          if (seq !== saveSeqRef.current || pendingRef.current) return;
          savedRef.current = previous;
          if (mountedRef.current) setDisabled(new Set(previous));
        })
        .finally(() => {
          savesInFlightRef.current -= 1;
        });
    }
    return savesInFlightRef.current > 0 ? savingRef.current.then(() => undefined) : null;
  }, [t, toast]);

  // Save what is pending when the picker unmounts (e.g. the chat page is left).
  useEffect(() => () => void flush(), [flush]);

  const update = useCallback(
    (next: Set<string>) => {
      if (tools === null) return;
      setDisabled(next);
      pendingRef.current = next;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => void flush(), SAVE_DELAY_MS);
    },
    [flush, tools],
  );

  const switchable = useMemo(() => (tools ?? []).filter((tool) => !tool.locked), [tools]);
  const total = switchable.length;
  const onCount = switchable.filter((tool) => !disabled.has(tool.name)).length;
  const partial = total > 0 && onCount < total;
  return { tools, loadFailed, retry: load, disabled, update, flush, switchable, total, onCount, partial };
}

/**
 * Turns the assistant's tools on and off: a searchable, grouped panel with one-click presets,
 * next to `anchor` (a bottom sheet on phones and short screens). The composer's options menu
 * opens it. The choice is saved to the account and applies from the next message, in every chat.
 */
export function ToolsPicker({
  choice,
  open,
  onOpenChange,
  anchor,
}: {
  choice: ToolChoice;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** What the popover is placed against: the control that opened it. */
  anchor: HTMLElement | null;
}) {
  const { t } = useTranslation();
  const compact = useWindowSizeClass() === 'compact';
  // Phones held sideways are wide enough for the popover but too short for its list.
  const short = useMediaQuery('(max-height: 499.98px)');
  const asSheet = compact || short;
  const [query, setQuery] = useState('');
  const { tools, loadFailed, retry, disabled, update, flush, switchable, total, onCount } = choice;
  const ready = tools !== null;

  const close = useCallback(() => {
    onOpenChange(false);
    setQuery('');
    void flush();
  }, [flush, onOpenChange]);

  const preset: Preset = useMemo(() => {
    if (disabled.size === 0) return 'all';
    if (onCount === 0) return 'none';
    const writes = new Set(switchable.filter((tool) => tool.category !== 'read').map((tool) => tool.name));
    return sameSet(disabled, writes) ? 'read' : 'custom';
  }, [disabled, onCount, switchable]);

  const applyPreset = (value: Preset) => {
    if (value === 'all') update(new Set());
    else if (value === 'none') update(new Set(switchable.map((tool) => tool.name)));
    else if (value === 'read') update(new Set(switchable.filter((tool) => tool.category !== 'read').map((tool) => tool.name)));
  };

  const setMany = (names: string[], on: boolean) => {
    const next = new Set(disabled);
    names.forEach((name) => (on ? next.delete(name) : next.add(name)));
    update(next);
  };

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = (tool: AssistantToolMetadata) =>
      !q || tool.name.toLowerCase().includes(q) || tool.title.toLowerCase().includes(q) || tool.description.toLowerCase().includes(q);
    return GROUP_ORDER.map((group) => ({ group, tools: (tools ?? []).filter((tool) => tool.group === group && matches(tool)) })).filter(
      (entry) => entry.tools.length > 0,
    );
  }, [tools, query]);

  const tokensOn = (tools ?? []).reduce((sum, tool) => sum + (tool.locked || !disabled.has(tool.name) ? tool.tokens : 0), 0);
  const compactNumber = (n: number) => new Intl.NumberFormat(uiLocale(), { notation: 'compact', maximumFractionDigits: 1 }).format(n);

  const groupLabel = (group: AssistantToolGroup) =>
    ({
      libraries: t('v2.assistant.tools.groups.libraries', 'Libraries & prompts'),
      projects: t('v2.assistant.tools.groups.projects', 'Projects & albums'),
      generation: t('v2.assistant.tools.groups.generation', 'Generation & queue'),
      campaigns: t('v2.assistant.tools.groups.campaigns', 'Campaigns & posts'),
      skills: t('v2.assistant.tools.groups.skills', 'Skills'),
      memory: t('v2.assistant.tools.groups.memory', 'Memory'),
      account: t('v2.assistant.tools.groups.account', 'Account & files'),
      core: t('v2.assistant.tools.groups.core', 'Conversation'),
    })[group];

  const panel = (
    <div className="v2-tools-panel" data-density="compact" data-mode={asSheet ? 'sheet' : 'popover'}>
      <div className="v2-tools-panel__head">
        <div className="v2-tools-panel__summary">
          <Text as="span" variant="title-small">{t('v2.assistant.tools.title', 'Tools')}</Text>
          <Text as="span" variant="label-medium" className="text-on-surface-variant tabular-nums">
            {t('v2.assistant.tools.summary', '{{on}} of {{total}} on · ≈{{tokens}} tokens', { on: onCount, total, tokens: compactNumber(tokensOn) })}
          </Text>
        </div>
        <ChoiceChips<Preset>
          aria-label={t('v2.assistant.tools.presets', 'Quick choice')}
          value={preset}
          onChange={applyPreset}
          options={[
            { value: 'all', label: t('v2.assistant.tools.presetAll', 'All on'), disabled: !ready },
            { value: 'read', label: t('v2.assistant.tools.presetRead', 'Read only'), disabled: !ready },
            { value: 'none', label: t('v2.assistant.tools.presetNone', 'All off'), disabled: !ready },
          ]}
        />
        <SearchField
          shape="field"
          value={query}
          onChange={setQuery}
          placeholder={t('v2.assistant.tools.search', 'Search tools')}
          className="v2-tools-panel__search"
        />
      </div>
      <div className="v2-tools-panel__list">
        {loadFailed ? (
          <div className="v2-tools-panel__empty">
            <Text variant="body-small" className="text-on-surface-variant">
              {t('v2.common.loadFailed', 'Could not load this list')}
            </Text>
            <Button variant="text" size="sm" onClick={() => void retry()}>
              {t('v2.common.retry', 'Retry')}
            </Button>
          </div>
        ) : tools === null ? (
          <div className="v2-center-pad">
            <LoadingIndicator size={32} aria-label={t('projectViewer.common.loading', 'Loading')} />
          </div>
        ) : groups.length === 0 ? (
          <Text variant="body-small" className="v2-tools-panel__empty text-on-surface-variant">
            {t('v2.assistant.tools.noMatches', 'No tools match.')}
          </Text>
        ) : (
          groups.map(({ group, tools: groupTools }) => {
            // The header acts on the whole group, matching the search or not.
            const names = switchable.filter((tool) => tool.group === group).map((tool) => tool.name);
            const groupOn = names.filter((name) => !disabled.has(name)).length;
            const locked = names.length === 0;
            return (
              <section key={group} className="v2-tools-group" aria-label={groupLabel(group)}>
                <label className="v2-tools-group__head" data-locked={locked ? '' : undefined}>
                  {locked ? (
                    <Icon name="lock" size={18} className="v2-tools-group__lock" />
                  ) : (
                    <Checkbox
                      checked={groupOn === names.length}
                      indeterminate={groupOn > 0 && groupOn < names.length}
                      onChange={() => setMany(names, groupOn < names.length)}
                      aria-label={groupLabel(group)}
                    />
                  )}
                  <Icon name={GROUP_ICONS[group]} size={16} className="v2-tools-group__icon" />
                  <span className="v2-tools-group__label">{groupLabel(group)}</span>
                  <span className="v2-tools-group__count tabular-nums">
                    {locked ? t('v2.assistant.tools.alwaysOn', 'Always on') : `${groupOn}/${names.length}`}
                  </span>
                </label>
                <ul className="v2-tools-group__items">
                  {groupTools.map((tool) => {
                    const on = tool.locked || !disabled.has(tool.name);
                    return (
                      <li key={tool.name}>
                        <label className="v2-tools-item" title={tool.description} data-off={on ? undefined : ''} data-locked={tool.locked ? '' : undefined}>
                          <Checkbox
                            checked={on}
                            disabled={tool.locked}
                            onChange={() => setMany([tool.name], !on)}
                            aria-label={tool.title || tool.name}
                          />
                          <span className="v2-tools-item__label v2-ellipsis">{tool.title || tool.name}</span>
                          {tool.category !== 'read' && (
                            <Icon
                              name={tool.category === 'destructive' ? 'delete' : 'edit'}
                              size={14}
                              className="v2-tools-item__kind"
                              data-kind={tool.category}
                              aria-label={tool.category === 'destructive'
                                ? t('v2.assistant.tools.kindDelete', 'Deletes data')
                                : t('v2.assistant.tools.kindWrite', 'Changes data')}
                            />
                          )}
                        </label>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })
        )}
      </div>
      <div className="v2-tools-panel__foot">
        <Text as="p" variant="body-small" className="text-on-surface-variant">
          {t('v2.assistant.tools.footnote', 'Saved for all chats. Applies from your next message; fewer tools leave more room for the conversation.')}
        </Text>
        {asSheet && (
          <Button variant="filled" size="sm" onClick={close}>
            {t('v2.common.done', 'Done')}
          </Button>
        )}
      </div>
    </div>
  );

  return (
    <>
      {asSheet ? (
        <BottomSheet open={open} onClose={close} className="v2-tools-sheet" aria-label={t('v2.assistant.tools.title', 'Tools')}>
          {panel}
        </BottomSheet>
      ) : (
        <ToolsPopover open={open} anchor={anchor} onClose={close} label={t('v2.assistant.tools.title', 'Tools')}>
          {panel}
        </ToolsPopover>
      )}
    </>
  );
}

/** A non-modal panel next to its anchor; Escape and clicks outside close it. */
function ToolsPopover({ open, anchor, onClose, label, children }: { open: boolean; anchor: HTMLElement | null; onClose: () => void; label: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLElement | null>(anchor);
  anchorRef.current = anchor;
  const { style, placement } = useAnchorPosition({ anchor, floatingRef: ref, open, placement: 'top-start', fitHeight: true, offset: 8 });
  useLayer(open, {
    onEscape: () => {
      onClose();
      anchor?.focus({ preventScroll: true });
    },
    onOutsidePointerDown: onClose,
    refs: [ref, anchorRef],
  });
  // The panel is hidden until it is placed, so focus the search once it is shown.
  const placed = style.visibility !== 'hidden';
  useEffect(() => {
    if (open && placed) ref.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus({ preventScroll: true });
  }, [open, placed]);
  if (!open) return null;
  return (
    <Portal>
      <div
        ref={ref}
        role="dialog"
        aria-label={label}
        className={cx('m3-menu v2-tools-popover')}
        data-state="open"
        data-placement={placement}
        style={{ ...style, maxWidth: 'calc(100vw - 16px)' }}
      >
        {children}
      </div>
    </Portal>
  );
}
