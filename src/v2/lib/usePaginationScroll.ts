import { useLayoutEffect, useRef, type RefObject } from 'react';
import { scrollElementToTop, scrollListToTop } from '../../lib/scroll';

interface PaginationScrollOptions {
  page: number;
  pageSize?: number | 'all';
  /** A separate results pane, such as the album or a picker grid. */
  containerRef?: RefObject<HTMLElement | null>;
  enabled?: boolean;
  /** Jump instead of gliding. A virtual list measures its rows on the way up, which stops a smooth scroll. */
  instant?: boolean;
}

/**
 * Scroll once when paging changes, regardless of which control or URL update
 * changed it. Without a separate pane, attach the returned ref to the page.
 * Initial renders, refreshes, and changes in inactive tabs keep their position.
 */
export function usePaginationScroll({ page, pageSize, containerRef, enabled = true, instant = false }: PaginationScrollOptions) {
  const pageRef = useRef<HTMLDivElement>(null);
  const previous = useRef({ page, pageSize });

  useLayoutEffect(() => {
    const changed = previous.current.page !== page || previous.current.pageSize !== pageSize;
    previous.current = { page, pageSize };
    if (!enabled || !changed) return;

    if (containerRef) scrollElementToTop(containerRef.current, instant);
    else if (pageRef.current) scrollListToTop(pageRef.current);
  }, [page, pageSize, containerRef, enabled, instant]);

  return pageRef;
}
