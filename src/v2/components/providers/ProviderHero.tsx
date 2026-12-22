import { useState, type ReactNode } from 'react';
import { Button, cx, Shape, Text, useWindowSizeClass } from '../../../m3';
import type { ProviderType } from '../../../types';
import { ProviderMark } from './ProviderMark';
import { serviceMeta } from './providerMeta';
import { useBackLink } from '../../lib/returnAddress';

export interface ProviderHeroProps {
  type: ProviderType | string;
  backLink: { to: string; label: string };
  /** Small line above the title; the service's name by default. */
  kicker?: ReactNode;
  title: ReactNode;
  /** Quiet line under the title, e.g. the custom address. */
  subtitle?: ReactNode;
  /** Status pills beside the title. */
  badges?: ReactNode;
  description?: ReactNode;
  /** Figures under the description. */
  stats?: ReactNode;
  actions?: ReactNode;
  className?: string;
}

/**
 * The header of a single provider's pages, in its service's color: its mark and shape (which morph
 * when the service changes), name, status, figures and actions.
 */
export function ProviderHero({ type, backLink, kicker, title, subtitle, badges, description, stats, actions, className }: ProviderHeroProps) {
  const [active, setActive] = useState(false);
  const backTo = useBackLink();
  const compact = useWindowSizeClass() === 'compact';
  const service = serviceMeta(type);
  const subtitleLine = subtitle && (
    <Text as="span" variant="body-medium" className="v2-provider-hero__subtitle">
      {subtitle}
    </Text>
  );
  return (
    <header className={cx('v2-provider-hero', className)} data-tone={service.tone} onPointerEnter={() => setActive(true)} onPointerLeave={() => setActive(false)}>
      <Shape name={service.shape} size={420} morph="slow" className="v2-provider-hero__backdrop" />
      <div className="v2-provider-hero__top">
        <Button variant="text" size="xs" icon="arrow_back" {...backTo(backLink.to)} title={backLink.label} className="v2-provider-hero__back">
          <span className="v2-provider-hero__back-label">{backLink.label}</span>
        </Button>
        {actions && <div className="v2-provider-hero__actions">{actions}</div>}
      </div>
      <div className="v2-provider-hero__heading">
        <ProviderMark type={type} size={compact ? 48 : 88} active={active} className="v2-provider-hero__mark" />
        <div className="v2-provider-hero__titles">
          <Text as="span" variant="label-large" emphasized className="v2-provider-hero__kicker">
            {kicker ?? service.label}
          </Text>
          <span className="v2-provider-hero__title-line">
            <Text as="h1" variant="headline-large" emphasized className="v2-provider-hero__title">
              {title}
            </Text>
            {!compact && badges}
          </span>
          {!compact && subtitleLine}
        </div>
      </div>
      {compact && (badges || subtitle) && (
        <div className="v2-provider-hero__facts">
          {badges}
          {subtitleLine}
        </div>
      )}
      {description && (
        <Text as="p" variant="body-large" className="v2-provider-hero__description">
          {description}
        </Text>
      )}
      {stats}
    </header>
  );
}
