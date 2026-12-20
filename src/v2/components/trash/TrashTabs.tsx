import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Tab, Tabs } from '../../../m3';
import { uiLocale } from '../../lib/format';
import { TRASH_SOURCES, type TrashSource } from './trashMeta';

export const TRASH_SOURCE_ICONS: Record<TrashSource, string> = { projects: 'folder', libraries: 'photo_library' };

export interface TrashTabsProps {
  value: TrashSource;
  onChange: (source: TrashSource) => void;
  /** What each bin holds; null while it loads. */
  counts: Record<TrashSource, number | null>;
  /** The open bin's own actions, at the end of the row. */
  actions?: ReactNode;
}

/** The two bins as primary tabs across the top of the pane, each with what it holds, and the open bin's actions beside them. */
export function TrashTabs({ value, onChange, counts, actions }: TrashTabsProps) {
  const { t } = useTranslation();
  return (
    <div className="v2-trash-tabs">
      <Tabs className="v2-trash-tabs__list" scrollable value={value} onChange={(next) => onChange(next as TrashSource)} aria-label={t('v2.trash.sourcesLabel')}>
        {TRASH_SOURCES.map((source) => {
          const count = counts[source];
          return (
            <Tab
              key={source}
              value={source}
              icon={TRASH_SOURCE_ICONS[source]}
              inlineIcon
              label={
                <>
                  {t(`v2.trash.sources.${source}`)}
                  {count !== null && count > 0 && <span className="v2-trash-tabs__count">{count.toLocaleString(uiLocale())}</span>}
                </>
              }
            />
          );
        })}
      </Tabs>
      {actions && <div className="v2-trash-tabs__actions">{actions}</div>}
    </div>
  );
}
