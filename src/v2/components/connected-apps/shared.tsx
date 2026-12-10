import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { AccessScope } from '../../../api';
import { uiLocale } from '../../lib/format';

/** Translation key of each scope; a colon cannot appear in an i18next key. */
export const SCOPE_KEYS: Record<AccessScope, 'mcpTools' | 'libraryRead' | 'libraryWrite' | 'albumRead' | 'albumWrite'> = {
  'mcp:tools': 'mcpTools',
  'library:read': 'libraryRead',
  'library:write': 'libraryWrite',
  'album:read': 'albumRead',
  'album:write': 'albumWrite',
};

/** The scopes of the open API, in the order the page lists them. */
export const OPEN_API_SCOPES: AccessScope[] = ['library:read', 'library:write', 'album:read', 'album:write'];

/** A token's or an app's scopes as small chips with their plain names. */
export function ScopeChips({ scopes }: { scopes: AccessScope[] }) {
  const { t } = useTranslation();
  return (
    <>
      {scopes.map((scope) => (
        <span key={scope} className="v2-info-chip" data-tone={scope === 'mcp:tools' ? 'primary' : 'tertiary'} title={scope}>
          {t(`v2.connectedApps.scopes.${SCOPE_KEYS[scope]}.label`)}
        </span>
      ))}
    </>
  );
}

/** Dates for the token and app lists: a short date, or minutes and hours for the last day. */
export function useConnectionDates() {
  const { t, i18n } = useTranslation();
  const formatDate = useCallback(
    (ts: number) => new Date(ts).toLocaleDateString(uiLocale(), { year: 'numeric', month: 'short', day: 'numeric' }),
    [i18n.language],
  );
  const formatRelative = useCallback((ts: number) => {
    const diff = Date.now() - ts;
    if (diff < 60_000) return t('mcpConnections.justNow');
    if (diff < 3600_000) return t('mcpConnections.relativeTime.m', { count: Math.floor(diff / 60_000) });
    if (diff < 86400_000) return t('mcpConnections.relativeTime.h', { count: Math.floor(diff / 3600_000) });
    return formatDate(ts);
  }, [t, formatDate]);
  return { formatDate, formatRelative };
}
