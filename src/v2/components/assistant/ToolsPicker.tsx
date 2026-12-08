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
  Tooltip,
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
const GROUP_ORDER: AssistantToolGroup[] = ['libraries', 'projects', 'generation', 'campaigns', 'skills', 'account', 'core'];
const GROUP_ICONS: Record<AssistantToolGroup, string> = {
  libraries: 'library_books',
  projects: 'photo_library',
  generation: 'auto_awesome',
  campaigns: 'campaign',
  skills: 'bolt',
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

/**
 * Turns the assistant's tools on and off. A chip in the composer toolbar that stays quiet while
 * every tool is on and shows `on/total` once some are off; it opens a searchable, grouped panel
 * (a bottom sheet on phones) with one-click presets. The choice is saved to the account and
 * applies from the next message, in every chat.
 */
export function ToolsPicker() {
  const { t } = useTranslation();
  const toast = useToast();
  const compact = useWindowSizeClass() === 'compact';
  // Phones held sideways are wide enough for the popover but too short for its list.
  const short = useMediaQuery('(max-height: 499.98px)');
  const asSheet = compact || short;
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [tools, setTools] = useState<AssistantToolMetadata[] | null>(toolsCache);
  const [disabled, setDisabled] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState('');
  const savedRef = useRef<Set<string>>(new Set());
  const pendingRef = useRef<Set<string> | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([loadTools(), loadAssistantSettings()])
      .then(([list, settings]) => {
        if (cancelled) return;
        const known = new Set(list.filter((tool) => !tool.locked).map((tool) => tool.name));
        const off = new Set(settings.disabledTools.filter((name) => known.has(name)));
        savedRef.current = off;
        setTools(list);
        setDisabled(off);
      })
      .catch(() => {
        if (!cancelled) setTools((current) => current ?? []);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const flush = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const next = pendingRef.current;
    pendingRef.current = null;
    if (!next || sameSet(next, savedRef.current)) return;
    const previous = savedRef.current;
    savedRef.current = next;
    saveAssistantSettings({ disabledTools: [...next] }).catch((error) => {
      console.error('Failed to save assistant tools:', error);
      savedRef.current = previous;
      setDisabled(new Set(previous));
      toast.error(t('v2.assistant.tools.saveFailed', 'Failed to save tool choices'));
    });
  }, [t, toast]);

  // Save what is pending when the picker unmounts (e.g. the chat page is left).
  useEffect(() => flush, [flush]);

  const update = useCallback(
    (next: Set<string>) => {
      setDisabled(next);
      pendingRef.current = next;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(flush, SAVE_DELAY_MS);
    },
    [flush],
  );

  const close = useCallback(() => {
    setOpen(false);
    setQuery('');
    flush();
  }, [flush]);

  const switchable = useMemo(() => (tools ?? []).filter((tool) => !tool.locked), [tools]);
  const total = switchable.length;
  const onCount = switchable.filter((tool) => !disabled.has(tool.name)).length;
  const partial = total > 0 && onCount < total;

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
            { value: 'all', label: t('v2.assistant.tools.presetAll', 'All on') },
            { value: 'read', label: t('v2.assistant.tools.presetRead', 'Read only') },
            { value: 'none', label: t('v2.assistant.tools.presetNone', 'All off') },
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
        {tools === null ? (
          <div className="v2-center-pad">
            <LoadingIndicator size={32} aria-label={t('projectViewer.common.loading', 'Loading')} />
          </div>
        ) : groups.length === 0 ? (
          <Text variant="body-small" className="v2-tools-panel__empty text-on-surface-variant">
            {t('v2.assistant.tools.noMatches', 'No tools match.')}
          </Text>
        ) : (
          groups.map(({ group, tools: groupTools }) => {
            const names = groupTools.filter((tool) => !tool.locked).map((tool) => tool.name);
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

  const label = partial
    ? t('v2.assistant.tools.chipPartial', 'Tools: {{on}} of {{total}} on', { on: onCount, total })
    : t('v2.assistant.tools.chip', 'Tools');

  return (
    <>
      <Tooltip title={label} describeChild={false} disabled={open} placement="top">
        <button
          ref={setAnchor}
          type="button"
          className="v2-model-chip v2-tools-chip m3-focus-ring"
          data-partial={partial ? '' : undefined}
          aria-label={label}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => (open ? close() : setOpen(true))}
        >
          <Icon name="handyman" size={16} />
          {partial && <span className="tabular-nums">{onCount}<span className="v2-tools-chip__total">/{total}</span></span>}
        </button>
      </Tooltip>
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
