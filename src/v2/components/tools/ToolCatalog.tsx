import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchAssistantTools, type AssistantToolMetadata, type AssistantToolSurface } from '../../../api';
import { Button, ChipSet, Dialog, FilterChip, Icon, Text } from '../../../m3';
import { EmptyState, LoadingState } from '../../ui/Page';
import { ListSearch } from '../../ui/ListSearch';
import { Row, RowList } from '../../ui/Rows';
import { StatusPill } from '../../ui/Stat';
import { useToast } from '../../ui/useToast';

const TOOL_CATEGORY_ICONS: Record<string, string> = {
  read: 'visibility',
  mutate: 'edit',
  destructive: 'delete',
};

/** The tools a surface lists, read once per page load. */
const catalogs = new Map<AssistantToolSurface, Promise<AssistantToolMetadata[]>>();

function loadCatalog(surface: AssistantToolSurface): Promise<AssistantToolMetadata[]> {
  let request = catalogs.get(surface);
  if (!request) {
    request = fetchAssistantTools(surface).then((result) => result.tools);
    request.catch(() => catalogs.delete(surface));
    catalogs.set(surface, request);
  }
  return request;
}

function formatSchemaType(schema: Record<string, unknown>): string {
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum.map(String).join(' | ');
  if (schema.type === 'array' && schema.items && typeof schema.items === 'object') {
    return `${formatSchemaType(schema.items as Record<string, unknown>)}[]`;
  }
  if (Array.isArray(schema.type)) return schema.type.map(String).join(' | ');
  if (typeof schema.type === 'string') return schema.type;
  return 'value';
}

function toolProperties(tool: AssistantToolMetadata) {
  const properties = tool.inputSchema.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return [];
  const required = Array.isArray(tool.inputSchema.required)
    ? new Set(tool.inputSchema.required.filter((item): item is string => typeof item === 'string'))
    : new Set<string>();
  return Object.entries(properties as Record<string, Record<string, unknown>>).map(([name, schema]) => ({
    name,
    required: required.has(name),
    type: formatSchemaType(schema),
    description: typeof schema.description === 'string' ? schema.description : '',
  }));
}

/**
 * The tools one surface offers: the in-app assistant, or the MCP server that
 * outside clients connect to. Both surfaces share most tools; a badge marks
 * the ones only this surface has, and each row shows roughly how many tokens
 * its definition costs a model on every call.
 */
export function ToolCatalog({ surface }: { surface: AssistantToolSurface }) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const [tools, setTools] = useState<AssistantToolMetadata[] | null>(null);
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState<'all' | AssistantToolMetadata['category']>('all');
  const [inspected, setInspected] = useState<AssistantToolMetadata | null>(null);

  useEffect(() => {
    let active = true;
    loadCatalog(surface)
      .then((list) => { if (active) setTools(list); })
      .catch((error) => {
        console.error('Failed to load tools:', error);
        if (active) {
          setTools([]);
          toast.error(t('assistant.errorOccurred', { defaultValue: 'Something went wrong. Try again.' }));
        }
      });
    return () => { active = false; };
  }, [surface, t]);

  const all = tools ?? [];
  const counts = useMemo(() => ({
    all: all.length,
    read: all.filter((tool) => tool.category === 'read').length,
    mutate: all.filter((tool) => tool.category === 'mutate').length,
    destructive: all.filter((tool) => tool.category === 'destructive').length,
  }), [all]);
  const totalTokens = useMemo(() => all.reduce((sum, tool) => sum + tool.tokens, 0), [all]);

  const visible = useMemo(() => {
    const query = search.trim().toLowerCase();
    return all.filter((tool) => (category === 'all' || tool.category === category)
      && (!query || tool.name.toLowerCase().includes(query) || tool.title.toLowerCase().includes(query) || tool.description.toLowerCase().includes(query)));
  }, [all, category, search]);

  const number = (value: number) => value.toLocaleString(i18n.language);
  const categoryLabel = (value: AssistantToolMetadata['category']) =>
    value === 'read' ? t('v2.assistant.toolsRead') : value === 'mutate' ? t('v2.assistant.toolsWrite') : t('v2.assistant.toolsDestructive');
  /** Shown only for tools the other surface lacks. */
  const onlyHere = (tool: AssistantToolMetadata) => tool.surfaces.length === 1 && tool.surfaces[0] === surface;
  const onlyHereLabel = surface === 'mcp' ? t('v2.toolCatalog.onlyMcp') : t('v2.toolCatalog.onlyAssistant');
  const properties = inspected ? toolProperties(inspected) : [];

  return (
    <div className="flex flex-col gap-3">
      <div className="v2-tool-toolbar">
        <ListSearch value={search} onChange={setSearch} label={t('v2.assistant.searchTools')} />
        <ChipSet className="v2-tool-chips">
          {(
            [
              ['all', t('v2.assistant.toolsAll'), counts.all],
              ['read', t('v2.assistant.toolsRead'), counts.read],
              ['mutate', t('v2.assistant.toolsWrite'), counts.mutate],
              ['destructive', t('v2.assistant.toolsDestructive'), counts.destructive],
            ] as const
          ).map(([value, label, count]) => (
            <FilterChip
              key={value}
              label={<>{label}<span className="v2-tool-count">{count}</span></>}
              selected={category === value}
              onClick={() => setCategory(value)}
            />
          ))}
        </ChipSet>
      </div>
      {tools !== null && all.length > 0 && (
        <Text variant="body-small" className="text-on-surface-variant">
          {t('v2.toolCatalog.summary', { count: all.length, tokens: number(totalTokens) })}
        </Text>
      )}
      {tools === null ? (
        <LoadingState minHeight={200} />
      ) : visible.length === 0 ? (
        <EmptyState icon="build" size="inline" title={t('v2.assistant.noToolsFound')} description={t('v2.assistant.noToolsFoundDescription')} />
      ) : (
        <RowList>
          {visible.map((tool) => (
            <Row
              key={tool.name}
              className="v2-tool-row"
              lead={
                <span className="v2-tool-row__icon" data-category={tool.category}>
                  <Icon name={TOOL_CATEGORY_ICONS[tool.category] ?? 'build'} size={20} />
                </span>
              }
              title={tool.title}
              meta={<span className="v2-tool-row__desc">{tool.description}</span>}
              actions={
                <>
                  {onlyHere(tool) && <span className="v2-info-chip" data-tone="tertiary">{onlyHereLabel}</span>}
                  <span className="v2-tool-row__tokens" title={t('v2.toolCatalog.tokensHint')}>
                    {t('v2.toolCatalog.tokens', { tokens: number(tool.tokens) })}
                  </span>
                  {tool.requiresConfirmation && (
                    <span className="v2-tool-row__approval" title={t('v2.assistant.toolNeedsApproval')}>
                      <Icon name="verified_user" size={18} />
                    </span>
                  )}
                  <Icon name="chevron_right" size={20} className="hidden text-on-surface-variant sm:inline-flex" />
                </>
              }
              onClick={() => setInspected(tool)}
            />
          ))}
        </RowList>
      )}

      <Dialog
        open={!!inspected}
        onClose={() => setInspected(null)}
        icon={inspected ? TOOL_CATEGORY_ICONS[inspected.category] ?? 'build' : 'build'}
        headline={inspected?.title}
        maxWidth={640}
        actions={
          <Button variant="text" onClick={() => setInspected(null)}>
            {t('projectViewer.common.close')}
          </Button>
        }
      >
        {inspected && (
          <div className="v2-tool-detail">
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill tone={inspected.category === 'read' ? 'tertiary' : inspected.category === 'mutate' ? 'success' : 'error'}>
                {categoryLabel(inspected.category)}
              </StatusPill>
              {inspected.requiresConfirmation && (
                <StatusPill tone="warning" icon="verified_user">
                  {t('v2.assistant.confirmationRequired')}
                </StatusPill>
              )}
              <code className="v2-tool-detail__name">{inspected.name}</code>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {inspected.surfaces.includes('assistant') && <span className="v2-info-chip">{t('v2.toolCatalog.surfaceAssistant')}</span>}
              {inspected.surfaces.includes('mcp') && <span className="v2-info-chip">{t('v2.toolCatalog.surfaceMcp')}</span>}
              <span className="v2-info-chip">{t('v2.toolCatalog.tokens', { tokens: number(inspected.tokens) })}</span>
            </div>
            <Text variant="body-medium" className="text-on-surface-variant">
              {inspected.description}
            </Text>
            <Text variant="title-small" emphasized>
              {t('v2.assistant.toolInputs')}
            </Text>
            {properties.length === 0 ? (
              <Text variant="body-small" className="text-on-surface-variant">
                {t('v2.assistant.noToolInputs')}
              </Text>
            ) : (
              <ul className="v2-tool-inputs">
                {properties.map((p) => (
                  <li key={p.name} className="v2-tool-inputs__item">
                    <span className="v2-tool-inputs__head">
                      <code className="v2-tool-inputs__name">{p.name}</code>
                      <span className="v2-info-chip">{p.type}</span>
                      <span className="v2-info-chip" data-tone={p.required ? 'error' : undefined}>
                        {p.required ? t('v2.assistant.requiredInput') : t('v2.assistant.optionalInput')}
                      </span>
                    </span>
                    {p.description && <span className="v2-tool-inputs__desc">{p.description}</span>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </Dialog>
    </div>
  );
}
