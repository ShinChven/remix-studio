import { useCallback, useLayoutEffect, type MouseEvent } from 'react';
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';

const STORAGE_KEY = 'v2.returnAddresses';
const MAX_ADDRESSES = 60;

function load(): Map<string, string> {
  try {
    return new Map(JSON.parse(sessionStorage.getItem(STORAGE_KEY) || '[]') as [string, string][]);
  } catch {
    return new Map();
  }
}

/** The search each page was last left with, by path. Kept for the browser tab, so a reload does not lose it. */
const lastSearch = load();

/** Notes how a page is being viewed: its page, filters, sort and tab, as written in its address. */
export function rememberAddress(pathname: string, search: string): void {
  lastSearch.delete(pathname);
  lastSearch.set(pathname, search);
  while (lastSearch.size > MAX_ADDRESSES) lastSearch.delete(lastSearch.keys().next().value as string);
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify([...lastSearch]));
  } catch {
    // Without storage the addresses last until the next reload.
  }
}

/** `to` as it was last viewed. Anything `to` asks for itself, such as a tab, has to match; otherwise it is used as given. */
export function returnAddress(to: string): string {
  const [pathname, query = ''] = to.split('?');
  const search = lastSearch.get(pathname);
  if (!search) return to;
  const seen = new URLSearchParams(search);
  return [...new URLSearchParams(query)].every(([key, value]) => seen.get(key) === value) ? pathname + search : to;
}

const RETURNING = { returning: true };

/** True when the page was reached by going back (or forward) to it, rather than opened anew. */
export function useIsReturning(): boolean {
  const { state } = useLocation();
  return useNavigationType() === 'POP' || (state as { returning?: boolean } | null)?.returning === true;
}

/** Keeps `returnAddress` up to date. Mounted once, by the app shell. */
export function useRememberAddress(): void {
  const { pathname, search } = useLocation();
  useLayoutEffect(() => rememberAddress(pathname, search), [pathname, search]);
}

/** Goes up to a page the way it was left: same page of results, filters, tab and scroll position. */
export function useGoBackTo(): (to: string) => void {
  const navigate = useNavigate();
  return useCallback((to: string) => void navigate(returnAddress(to), { state: RETURNING }), [navigate]);
}

/** Props for a link that goes up to a page the way it was left. */
export function useBackLink(): (to: string) => { href: string; onClick: (event: MouseEvent) => void } {
  const goBackTo = useGoBackTo();
  return useCallback(
    (to: string) => ({
      href: returnAddress(to),
      onClick: (event: MouseEvent) => {
        // A click meant for a new tab or window stays the browser's.
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        goBackTo(to);
      },
    }),
    [goBackTo],
  );
}
