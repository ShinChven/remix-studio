import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { imageDisplayUrl } from '../../../api';
import { Icon } from '../../../m3';
import type { TrashedProject, TrashItem } from '../../../types';
import { formatBytes, uiLocale } from '../../lib/format';
import { KindBadge } from '../../ui/KindBadge';
import type { PageHeroStat } from '../../ui/PageHero';
import { ShowcaseHero } from '../../ui/ShowcaseHero';
import { timeAgo, trashBytes, trashKind } from './trashMeta';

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
  /** Every item in the bin, from projects and libraries alike. */
  items: TrashItem[];
  /** Whole projects in the bin, beside the loose items. */
  projects: TrashedProject[];
}

/** The bin's header: what the whole bin holds, the space emptying it frees, and the last things thrown in. */
export function TrashHero({ items, projects }: TrashHeroProps) {
  const { t, i18n } = useTranslation();
  const oldest = [...items.map((item) => item.deletedAt), ...projects.map((entry) => entry.deletedAt)].reduce<number | null>((min, at) => (min === null || at < min ? at : min), null);
  // A binned project's size already counts its own items in the bin.
  const totalBytes = items.reduce((sum, item) => sum + (item.projectInTrash ? 0 : trashBytes(item)), 0) + projects.reduce((sum, entry) => sum + entry.totalSize, 0);
  const latest = [...items].sort((a, b) => b.deletedAt - a.deletedAt).slice(0, 3);

  // The space comes first: it is what emptying the bin is for.
  const stats: PageHeroStat[] = [];
  if (totalBytes > 0) stats.push({ key: 'space', icon: 'hard_drive', value: formatBytes(totalBytes), label: t('v2.trash.toFree') });
  if (items.length > 0) stats.push({ key: 'items', value: items.length.toLocaleString(uiLocale()), label: t('v2.trash.statItems', { count: items.length }) });
  if (projects.length > 0) stats.push({ key: 'projects', icon: 'folder_delete', value: projects.length.toLocaleString(uiLocale()), label: t('v2.trash.statProjects', { count: projects.length }) });
  if (oldest !== null) stats.push({ key: 'oldest', icon: 'history', label: t('v2.trash.statOldest', { time: timeAgo(oldest, i18n.language) }), title: new Date(oldest).toLocaleString(uiLocale()) });

  return (
    <ShowcaseHero
      className="v2-trash-hero"
      tone="tertiary"
      icon="delete"
      shape="arch"
      kicker={t('v2.shell.sections.manage')}
      title={t('trash.title')}
      description={t('trash.description')}
      stats={stats}
      fan={latest.map((item) => <TrashCard key={item.id} item={item} />)}
    />
  );
}
