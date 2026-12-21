import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { useLocation } from 'react-router-dom';
import { useIsReturning } from './returnAddress';

export interface Place {
  pathname: string;
  search: string;
}

const tabOf = (search: string) => new URLSearchParams(search).get('tab') ?? '';

/**
 * What a scroller does when the address changes. Going back to a page finds its old position, and
 * so does switching back to a tab; a page opened anew starts at its top. Paging and filtering a
 * list are left to the list.
 */
export function scrollStep(previous: Place | null, next: Place, returning: boolean): 'restore' | 'restore-tab' | 'top' | 'keep' {
  if (returning) return 'restore';
  if (!previous || previous.pathname !== next.pathname) return 'top';
  return tabOf(previous.search) === tabOf(next.search) ? 'keep' : 'restore-tab';
}

/** Scroll positions by scroller and address, and by scroller, page and tab. */
const positions = new Map<string, number>();
const addressKey = (scope: string, place: Place) => `${scope} ${place.pathname}?${place.search}`;
const tabKey = (scope: string, place: Place) => `${scope} ${place.pathname}#${tabOf(place.search)}`;

const STEADY_MS = 1000;
const GIVE_UP_MS = 10_000;
const USER_INPUT = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
const held = new WeakMap<HTMLElement, { top: number; release: () => void }>();

/**
 * Brings `el` to `top` and holds it there while its content loads, until the height has settled or
 * the user takes over.
 */
function holdScroll(el: HTMLElement, top: number, onSettled: () => void): void {
  held.get(el)?.release();
  el.scrollTop = top;
  if (top === 0) return;
  const started = performance.now();
  let steadySince = started;
  let height = -1;
  let frame = 0;
  const release = () => {
    cancelAnimationFrame(frame);
    held.delete(el);
    for (const type of USER_INPUT) window.removeEventListener(type, release, true);
  };
  const tick = () => {
    if (!el.isConnected) return release();
    const now = performance.now();
    const reachable = Math.min(top, el.scrollHeight - el.clientHeight);
    if (Math.abs(el.scrollTop - reachable) > 1) el.scrollTop = reachable;
    if (reachable < top - 1 || el.scrollHeight !== height) steadySince = now;
    height = el.scrollHeight;
    if (now - steadySince > STEADY_MS || now - started > GIVE_UP_MS) {
      release();
      onSettled();
      return;
    }
    frame = requestAnimationFrame(tick);
  };
  held.set(el, { top, release });
  for (const type of USER_INPUT) window.addEventListener(type, release, { capture: true, passive: true });
  tick();
}

/**
 * Remembers where a scroller was for each address and tab, and puts it back there when the user
 * returns. `newTab` is where a tab opens the first time: at the top, or wherever the scroller is
 * when the tabs share a header that scrolls with them.
 */
export function useScrollMemory(ref: RefObject<HTMLElement | null>, scope: string, newTab: 'top' | 'keep' = 'keep'): void {
  const { key, pathname, search } = useLocation();
  const returning = useIsReturning();
  const current = useRef<(Place & { key: string }) | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    const previous = current.current;
    if (!el || (previous?.key === key && previous.pathname === pathname && previous.search === search)) return;
    const place = { key, pathname, search };
    current.current = place;
    const save = (top: number) => {
      positions.set(addressKey(scope, place), top);
      positions.set(tabKey(scope, place), top);
    };
    const go = (top: number) => holdScroll(el, top, () => save(el.scrollTop));

    const step = scrollStep(previous, place, returning);
    if (step === 'top') {
      // A page opened anew forgets where its tabs were.
      for (const known of [...positions.keys()]) if (known.startsWith(`${scope} ${pathname}#`)) positions.delete(known);
      go(0);
    } else if (step === 'restore') {
      const top = positions.get(addressKey(scope, place));
      if (top !== undefined) go(top);
      else if (previous?.pathname !== pathname) go(0);
    } else if (step === 'restore-tab') {
      const top = positions.get(tabKey(scope, place));
      if (top !== undefined) go(top);
      else if (newTab === 'top') go(0);
    } else {
      save(held.get(el)?.top ?? el.scrollTop);
    }
  }, [ref, scope, newTab, key, pathname, search, returning]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onScroll = () => {
      const place = current.current;
      if (!place || held.has(el)) return;
      positions.set(addressKey(scope, place), el.scrollTop);
      positions.set(tabKey(scope, place), el.scrollTop);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [ref, scope]);
}
