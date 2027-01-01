import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, cx, IconButton, Portal, Text, Toolbar } from '../../m3';
import { useFitLevel } from '../lib/useFitLevel';
import { ActionMenu, type ActionMenuItem } from './ActionMenu';

/** Escape leaves selection and D triggers its delete action, unless a dialog, menu or field has focus. */
export function useEscapeClears(active: boolean, onClear: () => void, onDelete?: () => void) {
  const callbacksRef = useRef({ onClear, onDelete });
  callbacksRef.current = { onClear, onDelete };

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      const isEscape = event.key === 'Escape';
      const isDelete = (event.key === 'd' || event.key === 'D') && !event.metaKey && !event.ctrlKey && !event.altKey;
      if (!isEscape && !isDelete) return;
      const target = (event.target as HTMLElement | null) ?? (document.activeElement as HTMLElement | null);
      if (target?.closest('input:not([type="checkbox"], [type="radio"]), textarea, select, [contenteditable="true"], [role="menu"]')) return;
      if (document.querySelector('[aria-modal="true"], .m3-dialog-root, [role="menu"][data-state="open"]')) return;
      if (isEscape) {
        callbacksRef.current.onClear();
      } else if (callbacksRef.current.onDelete) {
        event.preventDefault();
        callbacksRef.current.onDelete();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active]);
}

// Floating toolbars on screen; the snackbar rises above the highest of them.
const docks = new Set<HTMLElement>();
let liftFrame = 0;
const SNACKBAR_GAP = 8;

function updateSnackbarLift() {
  liftFrame = 0;
  let offset = 0;
  for (const dock of docks) {
    if (dock.hidden) continue;
    offset = Math.max(offset, window.innerHeight - dock.getBoundingClientRect().top + SNACKBAR_GAP);
  }
  const root = document.documentElement;
  if (offset > 0) root.style.setProperty('--m3-snackbar-offset', `${Math.round(offset)}px`);
  else root.style.removeProperty('--m3-snackbar-offset');
}

function scheduleSnackbarLift() {
  if (!liftFrame) liftFrame = window.requestAnimationFrame(updateSnackbarLift);
}

/**
 * Docks a toolbar to the bottom edge of the page area, centred on the list its anchor sits in,
 * and keeps the snackbar above it. Hidden while the list itself is.
 */
function useDock(anchor: HTMLElement | null, dock: HTMLElement | null) {
  useLayoutEffect(() => {
    if (!anchor || !dock) return;
    const body = anchor.closest<HTMLElement>('.m3-scaffold__body');
    const place = () => {
      const list = anchor.getBoundingClientRect();
      const floor = body ? body.getBoundingClientRect().bottom : window.innerHeight;
      dock.hidden = list.width === 0;
      dock.style.left = `${list.left}px`;
      dock.style.width = `${list.width}px`;
      dock.style.setProperty('--_floor', `${Math.max(0, window.innerHeight - floor)}px`);
      scheduleSnackbarLift();
    };
    docks.add(dock);
    place();
    // The list moves when it or the page area beside the navigation changes size.
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    observer?.observe(anchor);
    observer?.observe(dock);
    if (body) observer?.observe(body);
    window.addEventListener('resize', place);
    return () => {
      docks.delete(dock);
      observer?.disconnect();
      window.removeEventListener('resize', place);
      scheduleSnackbarLift();
    };
  }, [anchor, dock]);
}

/**
 * A floating toolbar (M3 Expressive) at the bottom edge of the window, however short its list is.
 * Put it last in the list's section: it is centred on the section and never grows wider than it.
 * While shown, it lifts the snackbar above itself.
 */
export function FloatBar({ children, label, className, fit }: { children: ReactNode; label: string; className?: string; fit?: { ref: (element: HTMLDivElement | null) => void; level: number } }) {
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const [dock, setDock] = useState<HTMLDivElement | null>(null);
  useDock(anchor, dock);
  return (
    <div ref={setAnchor} className="v2-float-bar">
      <Portal>
        <div ref={setDock} className={cx('v2-float-bar__dock', className)}>
          <div ref={fit?.ref} className="v2-float-bar__fit" data-fit={fit?.level ?? 0}>
            <Toolbar type="floating" color="vibrant" aria-label={label}>
              {children}
            </Toolbar>
          </div>
        </div>
      </Portal>
    </div>
  );
}

export interface SelectionAction {
  key: string;
  label: string;
  icon: string;
  onClick: () => void;
  variant?: 'filled' | 'tonal';
  danger?: boolean;
  disabled?: boolean;
  loading?: boolean;
  hidden?: boolean;
  /** A menu instead of one action, e.g. a list of targets. */
  menu?: ActionMenuItem[];
}

export interface SelectionBarProps {
  selectedCount: number;
  /** Rows that can be selected in view. */
  totalCount: number;
  onSelectAll: () => void;
  onClear: () => void;
  actions: SelectionAction[];
  /** Further actions in the overflow menu. */
  menuItems?: ActionMenuItem[];
  /** Offers every match beyond the rows in view once all of those are selected. */
  allMatching?: { total: number; onSelect: () => void; loading?: boolean };
}

/**
 * What can be done with the selection, in a floating toolbar at the bottom of the window. Escape or
 * the close button clears. Where the list is narrow it gives up Select all's label first, then
 * the actions' labels, then all but the prominent actions (the rest move into its menu), so it
 * never spills over the edge.
 */
export function SelectionBar({ selectedCount, totalCount, onSelectAll, onClear, actions, menuItems = [], allMatching }: SelectionBarProps) {
  const { t } = useTranslation();
  const selecting = selectedCount > 0;
  const allSelected = selecting && selectedCount >= totalCount;
  const visible = actions.filter((action) => !action.hidden);
  const deleteAction = visible.find((action) => action.key === 'delete' && !action.disabled && !action.loading && !action.menu);
  const fit = useFitLevel<HTMLDivElement>(3, [selectedCount, totalCount, allMatching?.total, ...visible.map((action) => `${action.key}:${action.label}`)].join('|'));
  useEscapeClears(selecting, onClear, deleteAction?.onClick);

  if (!selecting) return null;
  const slimSelectAll = fit.level >= 1;
  const compact = fit.level >= 2;
  // Tightest: only the actions that stand out stay on the bar; the rest move into the menu.
  const minimal = fit.level >= 3;
  const shown = minimal ? visible.filter((action) => action.variant || action.danger || action.menu) : visible;
  const folded: ActionMenuItem[] = minimal ? visible.filter((action) => !shown.includes(action)).map((action) => ({ key: action.key, icon: action.icon, label: action.label, disabled: action.disabled || action.loading, onSelect: action.onClick })) : [];
  const offerMatching = allMatching && allSelected && allMatching.total > selectedCount;
  const selectAllIcon = offerMatching ? 'done_all' : allSelected ? 'deselect' : 'select_all';
  const selectAllLabel = offerMatching ? t('v2.selection.selectAllMatching', { count: allMatching.total }) : allSelected ? t('v2.selection.deselectAll') : t('v2.selection.selectAll', { count: totalCount });
  const onSelectAllClick = offerMatching ? allMatching.onSelect : allSelected ? onClear : onSelectAll;
  const selectAllItem: ActionMenuItem = { key: 'select-all', icon: selectAllIcon, label: selectAllLabel, onSelect: onSelectAllClick };
  const overflow = compact ? [...folded, { ...selectAllItem, divider: folded.length > 0 }, ...menuItems.map((item, index) => (index === 0 ? { ...item, divider: true } : item))] : menuItems;

  return (
    <FloatBar label={t('v2.selection.selected', { count: selectedCount })} fit={fit}>
      <IconButton icon="close" size="sm" label={t('v2.common.clearSelection')} tooltip onClick={onClear} />
      <Text as="span" variant="label-large" emphasized className="v2-float-bar__count">
        {t('v2.selection.selected', { count: selectedCount })}
      </Text>
      {compact ? null : slimSelectAll ? (
        <IconButton icon={selectAllIcon} size="sm" label={selectAllLabel} tooltip disabled={allMatching?.loading} onClick={onSelectAllClick} />
      ) : (
        <Button variant="text" size="sm" icon={selectAllIcon} loading={offerMatching ? allMatching.loading : undefined} onClick={onSelectAllClick}>
          {selectAllLabel}
        </Button>
      )}
      <span className="v2-float-bar__actions">
        {shown.map((action) =>
          action.menu ? (
            <ActionMenu key={action.key} label={action.label} icon={action.icon} size="sm" placement="top-end" items={action.menu} />
          ) : compact ? (
            <IconButton key={action.key} icon={action.icon} size="sm" variant={action.variant} label={action.label} tooltip disabled={action.disabled || action.loading} className={action.danger ? 'v2-icon-danger' : undefined} onClick={action.onClick} />
          ) : (
            <Button key={action.key} variant={action.variant ?? 'text'} size="sm" icon={action.icon} loading={action.loading} disabled={action.disabled} className={action.danger ? 'v2-button-danger' : undefined} onClick={action.onClick}>
              {action.label}
            </Button>
          ),
        )}
        {overflow.length > 0 && <ActionMenu label={t('v2.selection.moreActions')} items={overflow} size="sm" placement="top-end" />}
      </span>
    </FloatBar>
  );
}
