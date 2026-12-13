import { CheckCircle2, Film, Image as ImageIcon, Music, RefreshCw } from 'lucide-react';
import type { ProjectViewResult } from './shared/contracts';
import { useToolView } from './shared/runtime';
import { toProjectView, type ProjectStepView } from './project-model';
import { Header, StateMessage, Waiting, formatNumber, mount } from './shared/ui';
import './project-preview.css';

function StepPreview({ step }: { step: ProjectStepView }) {
  if (!step.preview) return null;
  const { kind, url } = step.preview;
  if (url && kind !== 'audio') {
    return <img className="pj-step-thumb" src={url} alt="" loading="lazy" />;
  }
  const Icon = kind === 'video' ? Film : kind === 'audio' ? Music : ImageIcon;
  return (
    <span className="pj-step-thumb pj-step-thumb-placeholder">
      <Icon size={18} aria-hidden />
    </span>
  );
}

function ProjectPreview() {
  const view = useToolView<ProjectViewResult>('project-preview');
  const { data, error, pending, t, canCallTools, mediaUrls } = view;

  if (!data && error) {
    return <div className="rs-view"><StateMessage tone="danger">{error}</StateMessage></div>;
  }
  if (!data) return <Waiting t={t} />;

  const project = toProjectView(data, mediaUrls, t);
  const projectId = project.projectId || (typeof view.toolArgs.projectId === 'string' ? view.toolArgs.projectId : '');

  const handleRefresh = () => {
    if (!projectId) return;
    void view.refetch('get_project', { projectId });
  };

  return (
    <div className={`rs-view${pending ? ' rs-busy' : ''}`}>
      <Header
        title={project.title}
        subtitle={project.status}
        url={project.url}
        onOpen={view.openLink}
        t={t}
      >
        {canCallTools && projectId ? (
          <button type="button" className="rs-button" disabled={pending} onClick={handleRefresh}>
            <RefreshCw size={14} aria-hidden />
            <span className="rs-label-collapsible">{t('refresh')}</span>
          </button>
        ) : null}
      </Header>

      {project.summary ? (
        <p className="pj-summary">
          <CheckCircle2 size={16} aria-hidden />
          <span>{project.summary}</span>
        </p>
      ) : null}

      {project.chips.length > 0 ? (
        <div className="pj-meta">
          {project.chips.map((chip) => (
            <span key={chip} className="rs-badge">{chip}</span>
          ))}
        </div>
      ) : null}

      {project.description ? <p className="pj-desc">{project.description}</p> : null}

      {project.stats.length > 0 ? (
        <div className="pj-stats">
          {project.stats.map((stat) => (
            <div key={stat.label} className="pj-stat" data-tone={stat.tone}>
              <span className="pj-stat-value">{formatNumber(stat.value, t.locale)}</span>
              <span className="pj-stat-label">{stat.label}</span>
            </div>
          ))}
        </div>
      ) : null}

      {error ? <StateMessage tone="danger">{error}</StateMessage> : null}

      {project.promptPreviews.length > 0 ? (
        <section className="pj-section">
          <h2 className="pj-section-title">{t('samplePrompts')}</h2>
          <ul className="pj-steps">
            {project.promptPreviews.map((prompt, index) => (
              <li key={index} className="pj-step">
                <p className="pj-step-text rs-clamp-4">{prompt}</p>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {project.steps ? (
        <section className="pj-section">
          <h2 className="pj-section-title">
            {t('workflow')} ({project.steps.length})
          </h2>
          {project.steps.length === 0 ? (
            <StateMessage>{t('noWorkflow')}</StateMessage>
          ) : (
            <ol className="pj-steps">
              {project.steps.map((step, index) => (
                <li key={index} className="pj-step" data-disabled={step.disabled ? '' : undefined}>
                  <span className="pj-step-index">{index + 1}</span>
                  <div className="pj-step-body">
                    <div className="pj-step-top">
                      <span className="pj-step-label">{step.label}</span>
                      {step.library ? (
                        <span className="rs-badge" data-tone={step.library.missing ? 'warning' : 'info'}>
                          {step.library.name}
                          {step.library.itemCount != null ? ` · ${t('items', { count: formatNumber(step.library.itemCount, t.locale) })}` : ''}
                        </span>
                      ) : null}
                      {step.disabled ? (
                        <span className="rs-badge" data-tone="warning">{t('disabled')}</span>
                      ) : null}
                      {step.tags.map((tag) => (
                        <span key={tag} className="rs-badge">#{tag}</span>
                      ))}
                    </div>
                    {step.text ? <p className="pj-step-text rs-clamp-4">{step.text}</p> : null}
                    {step.models.length > 0 ? <p className="pj-step-text">{step.models.join(', ')}</p> : null}
                    {step.emptySlot ? <p className="pj-step-muted">{t('emptySlot')}</p> : null}
                  </div>
                  <StepPreview step={step} />
                </li>
              ))}
            </ol>
          )}
        </section>
      ) : canCallTools && projectId ? (
        <div className="pj-section-head">
          <span />
          <button type="button" className="rs-button" disabled={pending} onClick={handleRefresh}>
            {t('loadProject')}
          </button>
        </div>
      ) : null}
    </div>
  );
}

mount(<ProjectPreview />);
