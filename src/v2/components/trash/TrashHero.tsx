import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { imageDisplayUrl } from '../../../api';
import { Icon } from '../../../m3';
import type { TrashedProject, TrashItem } from '../../../types';
import { formatBytes, uiLocale } from '../../lib/format';
import { KindBadge } from '../../ui/KindBadge';
import type { PageHeroStat } from '../../ui/PageHero';
import { ShowcaseHero } from '../../ui/ShowcaseHero';
import { timeAgo, trashBytes, trashKey, trashKind, type TrashSource } from './trashMeta';

/** One deleted item as a card: its picture, the start of its text, or its kind's badge. */
function TrashCard({ item }: { item: TrashItem }) {
  const [broken, setBroken] = useState(false);
  const kind = trashKind(item);
  const poster = broken ? '' : item.thumbnailUrl || (kind === 'image' ? item.optimizedUrl || item.imageUrl : '');
  return (
    <span className="v2-trash-card" data-kind={poster ? 'picture' : kind}>
      {poster ? (
        <>
          <img src={imageDisplayUrl(poster)} alt="" referrerPolicy="no-referrer" decoding="async" onError={() => setBroken(true)} />
          {kind === 'video' && (
            <span className="v2-trash-card__play">
              <Icon name="play_arrow" size={18} filled />
            </span>
          )}
        </>
      ) : kind === 'text' ? (
        <span className="v2-trash-card__text">{item.textContent || item.prompt}</span>
      ) : (
        <KindBadge kind={kind} size={56} tone="container" />
      )}
    </span>
  );
}

export interface TrashHeroProps {
  /** Everything in the bin; null until it has loaded. */
  items: TrashItem[] | null;
  /** Which bin is shown; names the parents in the stats. */
  source: TrashSource;
  /** Whole projects in the bin, beside the album items. */
  projects?: TrashedProject[];
  actions: ReactNode;
}

/** The bin's header: what it holds, the space it takes, the page actions, and the last things thrown in. */
export function TrashHero({ items, source, projects = [], actions }: TrashHeroProps) {
  const { t, i18n } = useTranslation();
  const all = items ?? [];
  const projectCount = new Set([...all.map((item) => item.projectId), ...projects.map((entry) => entry.id)]).size;
  const oldest = [...all.map((item) => item.deletedAt), ...projects.map((entry) => entry.deletedAt)].reduce<number | null>((min, at) => (min === null || at < min ? at : min), null);
  // A binned project's size already counts its own items in the bin.
  const totalBytes = all.reduce((sum, item) => sum + (item.projectInTrash ? 0 : trashBytes(item)), 0) + projects.reduce((sum, entry) => sum + entry.totalSize, 0);
  const latest = [...all].sort((a, b) => b.deletedAt - a.deletedAt).slice(0, 3);

  const stats: PageHeroStat[] = [];
  if (all.length > 0 || projects.length > 0) {
    if (all.length > 0) stats.push({ key: 'items', value: all.length.toLocaleString(uiLocale()), label: t('v2.trash.statItems', { count: all.length }) });
    stats.push({ key: 'projects', icon: source === 'libraries' ? 'photo_library' : 'folder', value: projectCount.toLocaleString(uiLocale()), label: t(trashKey(source, 'statProjects'), { count: projectCount }) });
    if (totalBytes > 0) stats.push({ key: 'space', icon: 'hard_drive', value: formatBytes(totalBytes), label: t('v2.trash.toFree') });
    if (oldest !== null) stats.push({ key: 'oldest', icon: 'history', label: t('v2.trash.statOldest', { time: timeAgo(oldest, i18n.language) }), title: new Date(oldest).toLocaleString(uiLocale()) });
  }

  return (
    <ShowcaseHero
      tone="tertiary"
      icon="delete"
      shape="arch"
      kicker={t('v2.shell.sections.manage')}
      title={t('trash.title')}
      description={t('trash.description')}
      stats={stats}
      actions={actions}
      fan={latest.map((item) => <TrashCard key={item.id} item={item} />)}
    />
  );
}
