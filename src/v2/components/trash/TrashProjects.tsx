import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { imageDisplayUrl } from '../../../api';
import { projectMediaType } from '../../../lib/project-media';
import { Icon, IconButton, Text } from '../../../m3';
import type { TrashedProject } from '../../../types';
import { formatBytes, uiLocale } from '../../lib/format';
import { ActionMenu, type ActionMenuItem } from '../../ui/ActionMenu';
import { KindBadge } from '../../ui/KindBadge';
import type { Leaving } from './TrashGrid';
import { timeAgo } from './trashMeta';

export interface TrashProjectsProps {
  projects: TrashedProject[];
  leaving: Map<string, Leaving>;
  menuItems: (project: TrashedProject) => ActionMenuItem[];
  onRestore: (project: TrashedProject) => void;
  onDelete: (project: TrashedProject) => void;
}

function ProjectCover({ project }: { project: TrashedProject }) {
  const [broken, setBroken] = useState(false);
  const kind = projectMediaType({ type: project.type, format: project.format, civitaiConfig: project.mediaType ? { mediaType: project.mediaType } : null });
  const poster = broken ? '' : project.cover?.thumbnailUrl || (kind === 'image' ? project.cover?.optimizedUrl || project.cover?.imageUrl : '');
  return (
    <span className="v2-trash-project__cover" data-kind={poster ? 'picture' : kind}>
      {poster ? <img src={imageDisplayUrl(poster)} alt="" referrerPolicy="no-referrer" decoding="async" onError={() => setBroken(true)} /> : <KindBadge kind={kind} size={40} tone="container" />}
    </span>
  );
}

/** Deleted projects, each waiting whole with its album: restore it or delete it forever. */
export function TrashProjects({ projects, leaving, menuItems, onRestore, onDelete }: TrashProjectsProps) {
  const { t, i18n } = useTranslation();
  if (projects.length === 0) return null;
  return (
    <section className="v2-trash-projects" aria-labelledby="v2-trash-projects-title">
      <header className="v2-trash-projects__head">
        <Icon name="folder_delete" size={20} />
        <Text as="h2" id="v2-trash-projects-title" variant="title-small" emphasized>
          {t('v2.trash.projects.title')}
        </Text>
        <span className="v2-trash-projects__count">{projects.length.toLocaleString(uiLocale())}</span>
      </header>
      <ul className="v2-trash-projects__list">
        {projects.map((project) => {
          const facts = [t('v2.trash.projects.items', { count: project.albumCount + project.trashItemCount }), project.totalSize > 0 ? formatBytes(project.totalSize) : null].filter(Boolean).join(' · ');
          return (
            <li key={project.id} className="v2-trash-project" data-leaving={leaving.get(project.id)}>
              <ProjectCover project={project} />
              <span className="v2-trash-project__text">
                <Text as="span" variant="title-small" className="truncate" title={project.name}>
                  {project.name}
                </Text>
                <Text as="span" variant="body-small" className="v2-trash-project__meta truncate">
                  {facts}
                </Text>
                <Text as="span" variant="body-small" className="v2-trash-project__meta truncate" title={new Date(project.deletedAt).toLocaleString(uiLocale())}>
                  {t('v2.trash.deletedAgo', { time: timeAgo(project.deletedAt, i18n.language) })}
                </Text>
              </span>
              <span className="v2-trash-project__tools">
                <IconButton icon="restore" size="sm" variant="tonal" label={t('v2.trash.restore')} tooltip onClick={() => onRestore(project)} />
                <IconButton icon="delete_forever" size="sm" label={t('v2.trash.deleteForever')} tooltip onClick={() => onDelete(project)} />
                <ActionMenu label={t('v2.project.moreActions')} items={menuItems(project)} size="sm" />
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
