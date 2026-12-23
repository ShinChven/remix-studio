import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useWakeLock } from '../../hooks/useWakeLock';
import { Button, CircularProgress, IconButton, ThemeScope, useMediaQuery } from '../../m3';
import { NumberField } from '../ui/NumberField';
import { CopyRefButton } from './CopyRefButton';
import type { AlbumItemHdrInfo } from '../../types';
import { composeUltraHdrUrl } from '../../lib/ultra-hdr-compositor';

export interface LightboxProps {
  images: string[];
  /** Parallel Ultra HDR metadata per image. Ready items render in Ultra HDR by default with SDR fallback. */
  hdrItems?: Array<AlbumItemHdrInfo | null>;
  /** Parallel AI references per image, built with `resourceRef`. Images without one get no copy button. */
  references?: Array<string | null>;
  startIndex: number;
  onClose: () => void;
  onDelete?: (index: number) => void;
  /** Restores the workflow that produced the image being viewed. */
  onReuse?: (index: number) => void;
  onIndexChange?: (index: number) => void;
  /** Another icon and label for the R and D actions, where they mean something else (e.g. restore from the trash). */
  reuseAction?: { icon: string; label: string };
  deleteAction?: { icon: string; label: string };
}

/** An unattended slideshow lets the display sleep again after this long. */
const WAKE_LOCK_MAX_MS = 30 * 60 * 1000;
const MIN_INTERVAL = 1;
const MAX_INTERVAL = 60;
const DEFAULT_INTERVAL = 3;
const INTERVAL_KEY = 'imageLightbox.slideshowInterval';
/** In fullscreen the controls hide after this long without input. */
const IDLE_HIDE_MS = 3000;
/** The click that wakes the controls must not also close the lightbox. */
const WAKE_GRACE_MS = 400;
const TRANSITIONS = ['none', 'fade', 'slide', 'zoom', 'blur', 'ripple'] as const;
type Transition = (typeof TRANSITIONS)[number];
const TRANSITION_KEY = 'imageLightbox.slideshowTransition';
const TRANSITION_MS = 1100;
const RING_RADIUS = 18;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
/** If the incoming image hasn't loaded by then, it is shown anyway and finishes loading in place. */
const SWAP_TIMEOUT_MS = 1500;
/** An Ultra HDR image needs its base and gain map fetched and spliced first, so it gets longer before SDR is shown instead. */
const HDR_SWAP_TIMEOUT_MS = 4000;

interface HdrSource {
  gainMapUrl: string;
  metadata: NonNullable<AlbumItemHdrInfo['gainMapMetadata']>;
  cacheKey: string;
}

function readyHdr(info: AlbumItemHdrInfo | null | undefined): HdrSource | null {
  if (!info || info.status !== 'ready' || !info.optGainMapUrl || !info.gainMapMetadata) return null;
  return {
    gainMapUrl: info.optGainMapUrl,
    metadata: info.gainMapMetadata,
    cacheKey: `${info.albumItemId}:${info.generatedHash || info.paramsHash}`,
  };
}

const composeHdr = (base: string, hdr: HdrSource) => composeUltraHdrUrl(base, hdr.gainMapUrl, hdr.metadata, hdr.cacheKey);

const clampIndex = (index: number, length: number) => (length <= 0 ? 0 : Math.min(Math.max(index, 0), length - 1));
const clampInterval = (value: number) => Math.min(Math.max(Math.round(value), MIN_INTERVAL), MAX_INTERVAL);

function readInterval() {
  try {
    const raw = localStorage.getItem(INTERVAL_KEY);
    const value = Number(raw);
    return raw === null || Number.isNaN(value) ? DEFAULT_INTERVAL : clampInterval(value);
  } catch {
    return DEFAULT_INTERVAL;
  }
}

function readTransition(): Transition {
  try {
    const raw = localStorage.getItem(TRANSITION_KEY);
    return (TRANSITIONS as readonly string[]).includes(raw ?? '') ? (raw as Transition) : 'none';
  } catch {
    return 'none';
  }
}

function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // The setting still applies for this visit.
  }
}

/**
 * Full-window image viewer: arrows and keys to browse, a slideshow with a countdown and
 * transitions, fullscreen with auto-hiding controls, and optional delete and reuse actions.
 */
export function Lightbox({ images, hdrItems, references, startIndex, onClose, onDelete, onReuse, onIndexChange, reuseAction, deleteAction }: LightboxProps) {
  const { t } = useTranslation();
  const compact = useMediaQuery('(max-width: 599.98px)');
  const [index, setIndex] = useState(() => clampIndex(startIndex, images.length));
  const [forceSdr, setForceSdr] = useState(false);
  // A composite is tied to the base image it was spliced from, so it is never shown over another.
  const [hdrComposed, setHdrComposed] = useState<{ base: string; url: string } | null>(null);
  const [playing, setPlaying] = useState(false);
  const [interval, setIntervalSec] = useState(readInterval);
  const [progress, setProgress] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [transition, setTransition] = useState<Transition>(readTransition);
  const [prevSrc, setPrevSrc] = useState<string | null>(null);
  const [idle, setIdle] = useState(false);
  const idleRef = useRef(false);
  const lastWake = useRef(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const onIndexChangeRef = useRef(onIndexChange);
  const lastSrc = useRef<string | undefined>(images[clampIndex(startIndex, images.length)]);
  // The image on screen and its position: it lags behind `index` while the next image loads.
  // `hdrUrl` is the Ultra HDR composite it was swapped in with, so HDR shows from the first frame.
  // An Ultra HDR start image is not shown in SDR first: the swap loads its composite.
  const [shown, setShown] = useState<{ src: string | undefined; index: number; hdrUrl: string | null }>(() => {
    const at = clampIndex(startIndex, images.length);
    return { src: readyHdr(hdrItems?.[at]) ? undefined : lastSrc.current, index: at, hdrUrl: null };
  });
  const shownSrc = shown.src;
  const preloaded = useRef<HTMLImageElement[]>([]);
  const loader = useRef<HTMLImageElement | null>(null);

  useEffect(() => {
    onIndexChangeRef.current = onIndexChange;
  }, [onIndexChange]);

  useEffect(() => {
    const next = clampIndex(startIndex, images.length);
    setIndex((prev) => (prev === next ? prev : next));
  }, [images.length, startIndex]);

  useEffect(() => {
    if (images.length === 0) return;
    const next = clampIndex(index, images.length);
    if (next !== index) {
      setIndex(next);
      return;
    }
    onIndexChangeRef.current?.(next);
  }, [index, images.length]);

  useEffect(() => {
    rootRef.current?.focus();
  }, []);

  useEffect(() => {
    const sync = () => setFullscreen(document.fullscreenElement != null);
    document.addEventListener('fullscreenchange', sync);
    sync();
    return () => {
      document.removeEventListener('fullscreenchange', sync);
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (!fullscreen) {
      idleRef.current = false;
      setIdle(false);
      return;
    }
    let timer = 0;
    const wake = () => {
      if (idleRef.current) {
        idleRef.current = false;
        lastWake.current = Date.now();
        setIdle(false);
      }
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        idleRef.current = true;
        setIdle(true);
      }, IDLE_HIDE_MS);
    };
    const events: (keyof WindowEventMap)[] = ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart', 'touchmove'];
    events.forEach((ev) => window.addEventListener(ev, wake, { passive: true }));
    wake();
    return () => {
      window.clearTimeout(timer);
      events.forEach((ev) => window.removeEventListener(ev, wake));
    };
  }, [fullscreen]);

  // Fullscreen covers the whole document so confirmation dialogs stay visible on top.
  const toggleFullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen().catch(() => {});
  };

  const requestDelete = (i: number) => {
    if (!onDelete) return;
    setPlaying(false);
    onDelete(i);
  };
  const requestReuse = (i: number) => {
    if (!onReuse) return;
    setPlaying(false);
    onReuse(i);
  };
  const applyInterval = (value: number) => {
    const next = clampInterval(value);
    setIntervalSec(next);
    store(INTERVAL_KEY, String(next));
  };
  const adjustInterval = (delta: number) =>
    setIntervalSec((prev) => {
      const next = clampInterval(prev + delta);
      store(INTERVAL_KEY, String(next));
      return next;
    });
  const cycleTransition = () =>
    setTransition((prev) => {
      const next = TRANSITIONS[(TRANSITIONS.indexOf(prev) + 1) % TRANSITIONS.length];
      store(TRANSITION_KEY, next);
      return next;
    });

  useEffect(() => {
    if (images.length <= 1 && playing) setPlaying(false);
  }, [images.length, playing]);

  useWakeLock(playing, WAKE_LOCK_MAX_MS);

  const currentIndex = clampIndex(index, images.length);
  const currentSrc = images[currentIndex];
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const hdrAt = (i: number) => (forceSdr ? null : readyHdr(hdrItems?.[i]));
  const targetHdr = hdrAt(currentIndex);
  const targetHdrRef = useRef(targetHdr);
  targetHdrRef.current = targetHdr;

  // The incoming image is swapped in only once loaded, so the current one stays on screen meanwhile.
  // An Ultra HDR item is loaded as its composite, so it never appears in SDR first.
  // The loader is held in a ref (a detached, unreferenced image can be collected and its decode()
  // never settle), and a timeout guarantees the swap even if loading stalls.
  useEffect(() => {
    if (!currentSrc) return;
    if (currentSrc === shownRef.current.src) {
      if (shownRef.current.index !== currentIndex) setShown((s) => ({ ...s, index: currentIndex }));
      return;
    }
    let done = false;
    const img = new Image();
    loader.current = img;
    const show = (hdrUrl: string | null) => {
      if (done) return;
      done = true;
      setShown({ src: currentSrc, index: currentIndex, hdrUrl });
    };
    const load = (url: string, hdrUrl: string | null) => {
      if (done) return;
      img.onload = () => {
        img.decode().then(() => show(hdrUrl), () => show(hdrUrl));
      };
      img.onerror = hdrUrl ? () => load(currentSrc, null) : () => show(null);
      img.src = url;
      if (img.complete && img.naturalWidth > 0) show(hdrUrl);
    };
    const hdr = targetHdrRef.current;
    if (hdr) {
      composeHdr(currentSrc, hdr).then(
        (url) => load(url, url),
        () => load(currentSrc, null),
      );
    } else {
      load(currentSrc, null);
    }
    const timer = window.setTimeout(() => show(null), hdr ? HDR_SWAP_TIMEOUT_MS : SWAP_TIMEOUT_MS);
    return () => {
      done = true;
      window.clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      if (loader.current === img) loader.current = null;
    };
  }, [currentSrc, currentIndex]);
  const swapping = !!currentSrc && currentSrc !== shownSrc;

  // Neighbours are decoded ahead so stepping either way is instant; an Ultra HDR one is
  // composed and decoded as its composite, which is what the swap will load.
  useEffect(() => {
    if (images.length <= 1) return;
    const i = clampIndex(index, images.length);
    const held: HTMLImageElement[] = [];
    preloaded.current = held;
    let cancelled = false;
    const decode = (url: string) => {
      const img = new Image();
      img.src = url;
      img.decode().catch(() => {});
      held.push(img);
    };
    const seen = new Set<string>();
    for (const n of [(i + 1) % images.length, (i - 1 + images.length) % images.length]) {
      const src = images[n];
      if (!src || seen.has(src)) continue;
      seen.add(src);
      const hdr = forceSdr ? null : readyHdr(hdrItems?.[n]);
      if (!hdr) {
        decode(src);
        continue;
      }
      composeHdr(src, hdr).then(
        (url) => {
          if (!cancelled) decode(url);
        },
        () => {
          if (!cancelled) decode(src);
        },
      );
    }
    return () => {
      cancelled = true;
    };
  }, [images, index, hdrItems, forceSdr]);

  // HDR info follows the image on screen, not the one still loading: pairing the next
  // item's gain map with the outgoing image splices the wrong two together.
  const shownIndex = shownSrc == null ? -1 : images[shown.index] === shownSrc ? shown.index : images.indexOf(shownSrc);
  const shownHdr = shownIndex >= 0 ? readyHdr(hdrItems?.[shownIndex]) : null;
  const hasReadyHdr = Boolean(shownHdr && shownSrc);

  // The composite the swap brought in shows at once. This covers what the swap could not:
  // HDR switched back on, a gain map that became ready or changed, or a swap that timed out to SDR.
  useEffect(() => {
    if (!shownHdr || forceSdr || !shownSrc) {
      setHdrComposed(null);
      return;
    }
    let cancelled = false;
    const base = shownSrc;
    composeHdr(base, shownHdr)
      .then((url) => {
        if (!cancelled) setHdrComposed({ base, url });
      })
      .catch(() => {
        if (!cancelled) setHdrComposed(null);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [forceSdr, shownSrc, shownHdr?.gainMapUrl, shownHdr?.cacheKey, shownHdr?.metadata]);

  const hdrComposedSrc = !forceSdr && hasReadyHdr ? (hdrComposed?.base === shownSrc ? hdrComposed.url : shown.hdrUrl) : null;
  const displaySrc = hdrComposedSrc ?? shownSrc;
  const lastDisplay = useRef(displaySrc);

  // The outgoing image stays underneath while the incoming one animates over it.
  useEffect(() => {
    const animating = playing && transition !== 'none';
    const prev = lastSrc.current;
    lastSrc.current = shownSrc;
    if (!animating || !prev || prev === shownSrc) {
      setPrevSrc(null);
      return;
    }
    // What was on screen, so an outgoing HDR image does not drop to SDR as it leaves.
    setPrevSrc(lastDisplay.current ?? prev);
    const timer = setTimeout(() => setPrevSrc(null), TRANSITION_MS);
    return () => clearTimeout(timer);
  }, [shownSrc, playing, transition]);

  useEffect(() => {
    lastDisplay.current = displaySrc;
  });

  // The countdown restarts once the next image is actually on screen.
  useEffect(() => {
    setProgress(0);
    if (!playing || images.length <= 1) return;
    let raf = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const p = Math.min((now - start) / 1000 / interval, 1);
      setProgress(p);
      if (p >= 1) {
        setIndex((prev) => (prev < images.length - 1 ? prev + 1 : 0));
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, interval, images.length, index, shownSrc]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      // Do not handle shortcuts when a dialog (e.g. delete confirmation) is open on top of the lightbox.
      if (document.querySelector('.m3-dialog-root')) return;
      if (e.key === 'Escape') {
        if (document.fullscreenElement) return;
        e.preventDefault();
        onClose();
        return;
      }
      if (images.length === 0) return;
      const inInput = (e.target as HTMLElement | null)?.tagName === 'INPUT';
      const current = clampIndex(index, images.length);
      if (inInput && e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      switch (e.key) {
        case 'f':
        case 'F':
          e.preventDefault();
          toggleFullscreen();
          return;
        case 'd':
        case 'D':
          if (!onDelete) return;
          e.preventDefault();
          requestDelete(current);
          return;
        case 'r':
        case 'R':
          if (!onReuse) return;
          e.preventDefault();
          requestReuse(current);
          return;
        case 'ArrowUp':
          e.preventDefault();
          adjustInterval(1);
          return;
        case 'ArrowDown':
          e.preventDefault();
          adjustInterval(-1);
          return;
        case ' ':
          e.preventDefault();
          if (images.length > 1) setPlaying((p) => !p);
          return;
        case 'ArrowLeft':
          e.preventDefault();
          setIndex((p) => (p > 0 ? p - 1 : images.length - 1));
          return;
        case 'ArrowRight':
          e.preventDefault();
          setIndex((p) => (p < images.length - 1 ? p + 1 : 0));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [images.length, onClose, onDelete, onReuse, index]);

  const bounded = clampIndex(index, images?.length ?? 0);
  if (!images || images.length === 0) return null;
  const reference = references?.[bounded];
  const stop = (e: MouseEvent) => e.stopPropagation();
  const prev = (e: MouseEvent) => {
    e.stopPropagation();
    setIndex((p) => (p > 0 ? p - 1 : images.length - 1));
  };
  const next = (e: MouseEvent) => {
    e.stopPropagation();
    setIndex((p) => (p < images.length - 1 ? p + 1 : 0));
  };

  return createPortal(
    <ThemeScope mode="dark">
      <div
        ref={rootRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        className="v2-lightbox"
        data-idle={idle ? '' : undefined}
        data-fullscreen={fullscreen ? '' : undefined}
        onClick={() => {
          if (Date.now() - lastWake.current < WAKE_GRACE_MS) return;
          onClose();
        }}
      >
        <div className="v2-lightbox__top v2-lightbox__chrome" onClick={stop}>
          {images.length > 1 && playing && (
            <>
              <div className="v2-lightbox__interval" title={`${t('projectViewer.imageLightbox.slideshowInterval')} (↑ / ↓)`}>
                <NumberField
                  aria-label={t('projectViewer.imageLightbox.slideshowInterval')}
                  min={MIN_INTERVAL}
                  max={MAX_INTERVAL}
                  integer
                  value={interval}
                  onValueChange={applyInterval}
                  suffixText={t('projectViewer.imageLightbox.seconds')}
                />
              </div>
              <Button variant="tonal" icon="auto_fix_high" onClick={cycleTransition} title={t('projectViewer.imageLightbox.transitionTitle')}>
                {t(`projectViewer.imageLightbox.transition.${transition}`)}
              </Button>
            </>
          )}
          {images.length > 1 && (
            <div className="v2-lightbox__play">
              <IconButton
                icon={playing ? 'pause' : 'play_arrow'}
                label={`${t(playing ? 'projectViewer.imageLightbox.stopSlideshow' : 'projectViewer.imageLightbox.startSlideshow')} (Space)`}
                tooltip
                variant="tonal"
                shape="round"
                shapeMorph={false}
                onClick={() => setPlaying((p) => !p)}
              />
              {playing && (
                <svg className="v2-lightbox__ring" viewBox="0 0 40 40" aria-hidden="true" focusable="false">
                  <circle className="v2-lightbox__ring-track" cx="20" cy="20" r={RING_RADIUS} />
                  <circle
                    className="v2-lightbox__ring-countdown"
                    cx="20"
                    cy="20"
                    r={RING_RADIUS}
                    strokeDasharray={RING_CIRCUMFERENCE}
                    strokeDashoffset={RING_CIRCUMFERENCE * progress}
                  />
                </svg>
              )}
            </div>
          )}
          {hasReadyHdr && (
            <IconButton
              icon="hdr_off"
              selectedIcon="hdr_on"
              selected={!forceSdr}
              label={forceSdr ? t('ultraHdr.lightboxShowHdr') : t('ultraHdr.lightboxShowSdr')}
              tooltip
              variant="tonal"
              onClick={() => setForceSdr((v) => !v)}
            />
          )}
          {reference && <CopyRefButton reference={reference} size="sm" variant="tonal" />}
          {onReuse && <IconButton icon={reuseAction?.icon ?? 'refresh'} label={`${reuseAction?.label ?? t('projectViewer.album.reuseWorkflow')} (R)`} tooltip variant="tonal" onClick={() => requestReuse(bounded)} />}
          {onDelete && <IconButton icon={deleteAction?.icon ?? 'delete'} label={`${deleteAction?.label ?? t('projectViewer.imageLightbox.deleteImage')} (D)`} tooltip variant="tonal" className="v2-button-danger" onClick={() => requestDelete(bounded)} />}
          <IconButton
            icon={fullscreen ? 'fullscreen_exit' : 'fullscreen'}
            label={`${t(fullscreen ? 'projectViewer.imageLightbox.exitFullscreen' : 'projectViewer.imageLightbox.enterFullscreen')} (F)`}
            tooltip
            variant="tonal"
            onClick={toggleFullscreen}
          />
          <IconButton icon="close" label={`${t('projectViewer.imageLightbox.close')} (Esc)`} tooltip variant="filled" onClick={onClose} />
        </div>

        {images.length > 1 && !compact && (
          <IconButton
            icon="chevron_left"
            label={`${t('projectViewer.imageLightbox.previous')} (←)`}
            tooltip
            variant="tonal"
            size="md"
            onClick={prev}
            className="v2-lightbox__nav v2-lightbox__nav--prev v2-lightbox__chrome m3-mirror-rtl"
          />
        )}

        {prevSrc && (
          <img
            src={prevSrc}
            alt=""
            aria-hidden
            className="v2-lightbox__image v2-lightbox__image--prev"
            style={prevSrc.startsWith('blob:') ? ({ dynamicRangeLimit: 'no-limit' } as React.CSSProperties) : undefined}
          />
        )}
        {displaySrc && (
          <img
            key={playing && transition !== 'none' ? `${shownSrc}-${transition}` : 'static'}
            src={displaySrc}
            alt={t('projectViewer.imageLightbox.previewAlt', { index: bounded + 1 })}
            className="v2-lightbox__image"
            style={hdrComposedSrc ? ({ dynamicRangeLimit: 'no-limit' } as React.CSSProperties) : undefined}
            onError={
              hdrComposedSrc
                ? () => {
                    setHdrComposed(null);
                    setShown((cur) => (cur.hdrUrl ? { ...cur, hdrUrl: null } : cur));
                  }
                : undefined
            }
            data-transition={playing && transition !== 'none' ? transition : undefined}
            onClick={stop}
          />
        )}
        {swapping && <CircularProgress size={40} aria-hidden className="v2-lightbox__loading" />}

        {images.length > 1 && !compact && (
          <IconButton
            icon="chevron_right"
            label={`${t('projectViewer.imageLightbox.next')} (→)`}
            tooltip
            variant="tonal"
            size="md"
            onClick={next}
            className="v2-lightbox__nav v2-lightbox__nav--next v2-lightbox__chrome m3-mirror-rtl"
          />
        )}

        {images.length > 1 && (
          <div className="v2-lightbox__bottom v2-lightbox__chrome" onClick={stop}>
            {compact && (
              <IconButton
                icon="chevron_left"
                label={`${t('projectViewer.imageLightbox.previous')} (←)`}
                variant="tonal"
                size="sm"
                onClick={prev}
                className="m3-mirror-rtl"
              />
            )}
            <span className="v2-lightbox__counter">
              {bounded + 1} / {images.length}
            </span>
            {compact && (
              <IconButton
                icon="chevron_right"
                label={`${t('projectViewer.imageLightbox.next')} (→)`}
                variant="tonal"
                size="sm"
                onClick={next}
                className="m3-mirror-rtl"
              />
            )}
          </div>
        )}
      </div>
    </ThemeScope>,
    document.body,
  );
}
