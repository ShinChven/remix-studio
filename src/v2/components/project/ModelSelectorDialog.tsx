import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog, Text } from '../../../m3';
import type { ProjectType, Provider } from '../../../types';
import { useModelDescriptions } from '../../lib/modelDescriptions';
import { ChoiceTiles } from '../../ui/ChoiceTiles';
import { EmptyState } from '../../ui/Page';
import { SearchField } from '../../ui/SearchField';
import { ProviderLogo } from '../ProviderLogo';

export interface ModelSelectorDialogProps {
  open: boolean;
  onClose: () => void;
  providers: Provider[];
  selectedProviderId: string;
  selectedModelId: string;
  onSelect: (providerId: string, modelId: string) => void;
  projectType?: ProjectType;
}

/** Picks the model a project generates with, grouped by provider and searchable. */
export function ModelSelectorDialog({ open, onClose, ...list }: ModelSelectorDialogProps) {
  const { t } = useTranslation();

  return (
    <Dialog
      open={open}
      onClose={onClose}
      headline={t('projectViewer.modelSelector.title')}
      fullScreen="compact"
      maxWidth={880}
      actions={
        <Text variant="label-small" className="me-auto uppercase tracking-widest text-on-surface-variant">
          {t('projectViewer.modelSelector.footer')}
        </Text>
      }
    >
      <ModelList {...list} />
    </Dialog>
  );
}

/** Mounted with the dialog, so each opening starts with an empty search at the selected model. */
function ModelList({ providers, selectedProviderId, selectedModelId, onSelect, projectType = 'image' }: Omit<ModelSelectorDialogProps, 'open' | 'onClose'>) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const bodyRef = useRef<HTMLDivElement>(null);
  const positioned = useRef(false);
  const descriptions = useModelDescriptions();

  const groups = useMemo(() => {
    const q = query.toLowerCase();
    return providers
      .map((provider) => ({
        ...provider,
        models: (provider.models || []).filter((m) => {
          const category = !m.category || m.category === projectType;
          const search = q === '' || m.name.toLowerCase().includes(q) || m.generatorId.toLowerCase().includes(q) || provider.name.toLowerCase().includes(q) || (descriptions[m.id] || '').toLowerCase().includes(q);
          return category && search;
        }),
      }))
      .filter((provider) => provider.models.length > 0);
  }, [providers, projectType, query, descriptions]);

  // Opens on the selected model. Providers can arrive after the dialog does, so it waits for the tile, then leaves scrolling alone.
  useLayoutEffect(() => {
    if (positioned.current) return;
    const scroller = bodyRef.current?.parentElement;
    const tile = bodyRef.current?.querySelector('[role="radio"][aria-checked="true"]');
    if (!scroller || !tile) return;
    positioned.current = true;
    const view = scroller.getBoundingClientRect();
    const rect = tile.getBoundingClientRect();
    // Not scrollIntoView, which would also scroll the dialog's ancestors.
    scroller.scrollTop += rect.top + rect.height / 2 - (view.top + view.height / 2);
  }, [groups]);

  const search = (value: string) => {
    positioned.current = true;
    setQuery(value);
    // Results start from the top, wherever the list was scrolled to.
    if (bodyRef.current?.parentElement) bodyRef.current.parentElement.scrollTop = 0;
  };

  return (
    <div ref={bodyRef} className="v2-model-select flex flex-col gap-4" data-density="compact">
      <Text variant="body-medium" className="text-on-surface-variant">
        {t('projectViewer.modelSelector.description')}
      </Text>
      <div className="v2-model-select__search">
        <SearchField value={query} onChange={search} placeholder={t('projectViewer.modelSelector.searchPlaceholder')} shape="field" autoFocus />
      </div>
      {providers.length === 0 ? (
        <EmptyState icon="dns" title={t('projectViewer.modelSelector.noProviders')} description={t('projectViewer.modelSelector.noProvidersHint')} size="inline" />
      ) : groups.length === 0 ? (
        <EmptyState icon="search_off" title={t('projectViewer.modelSelector.noModelsFound', { query })} size="inline" />
      ) : (
        groups.map((provider) => (
          <section key={provider.id} className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <ProviderLogo type={provider.type} size={24} />
              <Text as="h3" variant="title-small" emphasized>
                {provider.name}
              </Text>
              {provider.name.toLowerCase().replace(/\s/g, '') !== provider.type.toLowerCase().replace(/\s/g, '') && (
                <Text as="span" variant="label-small" className="uppercase tracking-widest text-on-surface-variant">
                  {provider.type}
                </Text>
              )}
            </div>
            <ChoiceTiles
              size="compact"
              columns={3}
              aria-label={provider.name}
              value={provider.id === selectedProviderId ? selectedModelId : ''}
              onChange={(modelId) => onSelect(provider.id, modelId)}
              options={provider.models.map((model) => ({ value: model.id, label: model.name, supportingText: descriptions[model.id] }))}
            />
          </section>
        ))
      )}
    </div>
  );
}
