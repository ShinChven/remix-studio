import { useTranslation } from 'react-i18next';
import { Card, CardActionArea, Icon, Text } from '../../../m3';
import type { ProjectGroup, ProjectType } from '../../../types';
import { formatBytes } from '../../lib/format';
import { ActionMenu } from '../../ui/ActionMenu';
import { KindBadge } from '../../ui/KindBadge';

export interface GroupCardProps {
  group: ProjectGroup;
  onOpen: (group: ProjectGroup) => void;
  onEdit: (group: ProjectGroup) => void;
  onDelete: (group: ProjectGroup) => void;
}

const TYPE_ORDER: ProjectType[] = ['audio', 'image', 'video', 'text', 'comfyui', 'civitai'];

/** Stacked collage card representing a single-membership project group. */
export function GroupCard({ group, onOpen, onEdit, onDelete }: GroupCardProps) {
  const { t } = useTranslation();
  const types = TYPE_ORDER.filter((type) => (group.typeCounts[type] ?? 0) > 0);
  const covers = group.covers.slice(0, 3);

  return (
    <div className="v2-group-card-wrap">
      <span className="v2-group-card__back" aria-hidden />
      <Card variant="filled" className="v2-group-card">
        <CardActionArea onClick={() => onOpen(group)}>
          <div className="v2-group-card__collage" data-count={covers.length}>
            {covers.length === 0 ? (
              <div className="v2-group-card__empty">
                <Icon name="folder_open" size={40} className="text-on-surface-variant" />
              </div>
            ) : (
              covers.map((cover) => (
                <div key={cover.projectId} className="v2-group-card__cell">
                  {cover.coverUrl ? (
                    <img src={cover.coverUrl} alt="" loading="lazy" decoding="async" />
                  ) : (
                    <div className="v2-group-card__fallback">
                      <KindBadge kind={cover.type} size={36} />
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
          <div className="v2-group-card__scrim" />
          <div className="v2-group-card__content">
            <div className="v2-group-card__kinds">
              {types.map((type) => (
                <KindBadge key={type} kind={type} size={22} tone="solid" />
              ))}
              <Text as="span" variant="label-small" className="v2-group-card__count">
                {t('v2.projectGroups.projectCount', { count: group.projectCount })}
              </Text>
            </div>
            <Text as="h3" variant="title-large" emphasized className="v2-group-card__title">
              {group.name}
            </Text>
            {group.description && (
              <Text as="p" variant="body-small" className="v2-group-card__description">
                {group.description}
              </Text>
            )}
            <div className="v2-group-card__meta">
              <Icon name="folder" size={16} />
              <span>{t('v2.projectGroups.projectCount', { count: group.projectCount })}</span>
              {group.totalSize > 0 && (
                <>
                  <span className="v2-dot" />
                  <span>{formatBytes(group.totalSize)}</span>
                </>
              )}
            </div>
          </div>
        </CardActionArea>
        <div className="v2-group-card__actions">
          <ActionMenu
            label={t('v2.common.more', { defaultValue: 'More options' })}
            icon="more_horiz"
            size="xs"
            className="v2-on-scrim"
            placement="top-end"
            items={[
              { key: 'edit', icon: 'edit', label: t('v2.projectGroups.editAndManage'), onSelect: () => onEdit(group) },
              { key: 'delete', icon: 'delete', label: t('v2.projectGroups.disband'), onSelect: () => onDelete(group), danger: true, divider: true },
            ]}
          />
        </div>
      </Card>
    </div>
  );
}
