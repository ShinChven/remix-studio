import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { imageDisplayUrl } from '../../../api';
import { projectMediaType } from '../../../lib/project-media';
import { Icon, IconButton, Text } from '../../../m3';
import type { TrashedProject } from '../../../types';
import { formatBytes, uiLocale } from '../../lib/format';
import type { TileSize } from '../../lib/viewPrefs';
import { ActionMenu, type ActionMenuItem } from '../../ui/ActionMenu';
import { KindBadge } from '../../ui/KindBadge';
import type { Leaving } from './TrashGrid';
import { timeAgo } from './trashMeta';

export interface TrashProjectsProps {
  projects: TrashedProject[];
  size: TileSize;
  leaving: Map<string, Leaving>;
  menuItems: (project: TrashedProject) => ActionMenuItem[];
  onRestore: (project: TrashedProject) => void;
  onDelete: (project: TrashedProject) => void;
  /** Narrows the bin to the project's own items in it. */
  onShowItems: (project: TrashedProject) => void;
}

const projectKind = (project: TrashedProject) => projectMediaType({ type: project.type, format: project.format, civitaiConfig: project.mediaType ? { mediaType: project.mediaType } : null });

/** The still a project shows, or nothing when only its kind can stand for it. */
const projectPoster = (project: TrashedProject) => project.cover?.thumbnailUrl || (projectKind(project) === 'image' ? project.cover?.optimizedUrl || project.cover?.imageUrl : undefined);

function ProjectCover({ project }: { project: TrashedProject }) {
  const [broken, setBroken] = useState(false);
  const poster = broken ? undefined : projectPoster(project);
  return poster ? (
    <img src={imageDisplayUrl(poster)} alt="" referrerPolicy="no-referrer" loading="lazy" decoding="async" onError={() => setBroken(true)} />
  ) : (
    <span className="v2-trash-shot__missing">
      <KindBadge kind={projectKind(project)} size={56} />
    </span>
  );
}

/**
 * Deleted projects, the first run of the bin: each a stack of its album behind its cover, waiting
 * whole to be restored or deleted forever, with the same tools as the items under it.
 */
export function TrashProjects({ projects, size, leaving, menuItems, onRestore, onDelete, onShowItems }: TrashProjectsProps) {
  const { t, i18n } = useTranslation();
  if (projects.length === 0) return null;
  const bytes = projects.reduce((sum, project) => sum + project.totalSize, 0);
  return (
    <section className="v2-trash-group" aria-labelledby="v2-trash-projects-title">
      <header className="v2-trash-group__head">
        <Text as="h3" id="v2-trash-projects-title" variant="title-small" emphasized className="v2-trash-group__label">
          <Icon name="folder_delete" size={18} className="v2-trash-group__icon" />
          <span className="truncate">{t('v2.trash.projects.title')}</span>
        </Text>
        <span className="v2-trash-group__meta">
          {t('v2.trash.projects.count', { count: projects.length })}
          {bytes > 0 && ` · ${formatBytes(bytes)}`}
        </span>
      </header>
      <div className="v2-shots v2-lib-shots v2-trash-shots v2-trash-folders" data-size={size}>
        {projects.map((project) => {
          const items = project.albumCount + project.trashItemCount;
          const showable = project.trashItemCount > 0;
          const cover = <ProjectCover project={project} />;
          return (
            <article key={project.id} className="v2-shot v2-lib-shot v2-trash-shot v2-trash-folder" data-empty-cover={projectPoster(project) ? undefined : ''} data-leaving={leaving.get(project.id)}>
              <div className="v2-shot__frame">
                {showable ? (
                  <button type="button" className="v2-shot__open" onClick={() => onShowItems(project)} aria-label={`${project.name} · ${t('v2.trash.projects.showItems', { count: project.trashItemCount })}`} title={t('v2.trash.projects.showItems', { count: project.trashItemCount })}>
                    {cover}
                  </button>
                ) : (
                  <span className="v2-shot__open v2-trash-folder__cover">{cover}</span>
                )}
                <div className="v2-shot__tools">
                  <IconButton icon="restore" size="xs" className="v2-shot__tool" label={t('v2.trash.projects.restoreProject')} tooltip onClick={() => onRestore(project)} />
                  <IconButton icon="delete_forever" size="xs" className="v2-shot__tool" label={t('v2.trash.deleteForever')} tooltip onClick={() => onDelete(project)} />
                  <ActionMenu label={t('v2.project.moreActions')} items={menuItems(project)} size="xs" className="v2-shot__tool" />
                </div>
                <span className="v2-shot__index">
                  <span className="v2-trash-shot__pill" title={t('v2.trash.projects.items', { count: items })}>
                    <Icon name="photo_library" size={12} />
                    <span className="v2-trash-folder__count">{t('v2.trash.projects.items', { count: items })}</span>
                    <span className="v2-trash-folder__count-short" aria-hidden>
                      {items.toLocaleString(uiLocale())}
                    </span>
                  </span>
                  {project.totalSize > 0 && <span>{formatBytes(project.totalSize)}</span>}
                </span>
              </div>
              <div className="v2-shot__caption">
                <span className="v2-trash-folder__name" title={project.name}>
                  {project.name}
                </span>
                <span className="v2-shot__sub" title={new Date(project.deletedAt).toLocaleString(uiLocale())}>
                  {t('v2.trash.deletedAgo', { time: timeAgo(project.deletedAt, i18n.language) })}
                </span>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
