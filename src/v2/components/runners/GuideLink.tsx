import { useTranslation } from 'react-i18next';
import { Button } from '../../../m3';

const GUIDE_URL = 'https://shinchven.github.io/remix-studio/integrations/remix-runner';

/**
 * Opens the documentation page about connecting a runner, renewing its access
 * and taking it away. In a header it keeps only its icon on a phone.
 */
export function GuideLink({ inHeader = false }: { inHeader?: boolean }) {
  const { t } = useTranslation();
  const label = t('v2.runners.guide');
  return (
    <Button
      variant="text"
      size={inHeader ? 'sm' : 'xs'}
      icon="menu_book"
      className={inHeader ? 'v2-runner-guide' : undefined}
      href={GUIDE_URL}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={label}
    >
      {label}
    </Button>
  );
}
