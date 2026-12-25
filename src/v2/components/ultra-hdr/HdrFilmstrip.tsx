import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Checkbox, ChipSet, cx, FilterChip, Icon, IconButton, Text } from '../../../m3';
import type { UltraHdrStudioItem } from '../../../api';
import { HDR_STATUS, hdrStatusOf } from './status';

export type FilterMode = 'all' | 'ready' | 'todo' | 'unset';

export function matchesFilter(item: UltraHdrStudioItem, filter: FilterMode): boolean {
  const status = hdrStatusOf(item.hdr);
  if (filter === 'all') return true;
  if (filter === 'ready') return status === 'ready';
  if (filter === 'unset') return status === 'unset';
  return status !== 'ready' && status !== 'unset';
}

export interface HdrFilmstripProps {
  compact?: boolean;
  allItems: UltraHdrStudioItem[];
  items: UltraHdrStudioItem[];
  activeId: string | null;
  selectedIds: Set<string>;
  filter: FilterMode;
  generating?: boolean;
  onFilter: (filter: FilterMode) => void;
  onActivate: (id: string) => void;
  onToggle: (id: string) => void;
  onSelectAll: () => void;
  onClearSelection: () => void;
  onGenerateSelected: () => void;
}

/** Horizontal strip of the album's images with status, filters and multi-select. */
export function HdrFilmstrip(props: HdrFilmstripProps) {
  const { t } = useTranslation();
  const { items, activeId, selectedIds } = props;
  const stripRef = useRef<HTMLDivElement>(null);
  const selecting = selectedIds.size > 0;
  const allSelected = items.length > 0 && items.every((it) => selectedIds.has(it.albumItemId));

  // Keep the current image in view without scrolling the page.
  useEffect(() => {
    if (!activeId || !stripRef.current) return;
    const el = stripRef.current.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(activeId)}"]`);
    if (!el) return;
    const strip = stripRef.current;
    const left = el.offsetLeft - strip.offsetLeft;
    if (left < strip.scrollLeft || left + el.offsetWidth > strip.scrollLeft + strip.clientWidth) {
      strip.scrollTo({ left: left - (strip.clientWidth - el.offsetWidth) / 2, behavior: 'smooth' });
    }
  }, [activeId, items.length]);

  const count = (filter: FilterMode) => props.allItems.filter((it) => matchesFilter(it, filter)).length;
  const filters: FilterMode[] = ['all', 'ready', 'todo', 'unset'];

  return (
    <section className="v2-hdr-strip" aria-label={t('ultraHdr.albumImages', { count: props.allItems.length })}>
      <div className="v2-hdr-strip__bar">
        {selecting ? (
          <div className="v2-hdr-strip__selection">
            <IconButton icon="close" size="xs" label={t('ultraHdr.clearSelection')} tooltip onClick={props.onClearSelection} />
            <Text variant="label-large" className="whitespace-nowrap">
              {t('ultraHdr.selectedCount', { count: selectedIds.size })}
            </Text>
            {props.compact ? (
              <IconButton
                icon="auto_awesome"
                size="xs"
                variant="tonal"
                label={t('ultraHdr.generateSelected', { count: selectedIds.size })}
                tooltip
                disabled={props.generating}
                onClick={props.onGenerateSelected}
              />
            ) : (
              <Button
                variant="tonal"
                size="xs"
                icon="auto_awesome"
                loading={props.generating}
                onClick={props.onGenerateSelected}
              >
                {t('ultraHdr.generateSelected', { count: selectedIds.size })}
              </Button>
            )}
          </div>
        ) : null}
        <ChipSet scroll className="v2-hdr-strip__filters" aria-label={t('ultraHdr.filterLabel')}>
          {filters.map((f) => (
            <FilterChip
              key={f}
              selected={props.filter === f}
              label={`${t(`ultraHdr.filter.${f}`)} · ${count(f)}`}
              onSelectedChange={() => props.onFilter(f)}
            />
          ))}
        </ChipSet>
        <IconButton
          icon={allSelected ? 'deselect' : 'select_all'}
          size="xs"
          label={allSelected ? t('ultraHdr.clearSelection') : t('ultraHdr.selectAll')}
          tooltip
          disabled={items.length === 0}
          onClick={allSelected ? props.onClearSelection : props.onSelectAll}
        />
      </div>

      {items.length === 0 ? (
        <Text variant="body-medium" className="v2-hdr-strip__empty">
          {t('ultraHdr.emptyFilter')}
        </Text>
      ) : (
        <div ref={stripRef} className="v2-hdr-strip__row" role="listbox" aria-label={t('ultraHdr.albumImages', { count: items.length })}>
          {items.map((item, index) => {
            const status = hdrStatusOf(item.hdr);
            const meta = HDR_STATUS[status];
            const active = item.albumItemId === activeId;
            const selected = selectedIds.has(item.albumItemId);
            return (
              <div
                key={item.albumItemId}
                data-item-id={item.albumItemId}
                className={cx('v2-hdr-thumb', selecting && 'is-selecting')}
                data-active={active ? '' : undefined}
                data-selected={selected ? '' : undefined}
              >
                <button
                  type="button"
                  role="option"
                  aria-selected={active}
                  className="v2-hdr-thumb__open m3-focus-ring"
                  aria-label={`#${index + 1} · ${t(meta.labelKey)}`}
                  onClick={(e) => (e.metaKey || e.ctrlKey || e.shiftKey ? props.onToggle(item.albumItemId) : props.onActivate(item.albumItemId))}
                >
                  {item.thumbnailUrl ? <img src={item.thumbnailUrl} alt="" loading="lazy" decoding="async" draggable={false} /> : <Icon name="image" />}
                </button>
                <span className="v2-hdr-thumb__status" data-tone={meta.tone} title={t(meta.labelKey)}>
                  <Icon name={meta.icon} size={14} />
                </span>
                <span className="v2-hdr-thumb__check">
                  <Checkbox checked={selected} onChange={() => props.onToggle(item.albumItemId)} aria-label={t('ultraHdr.selectItem')} />
                </span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
