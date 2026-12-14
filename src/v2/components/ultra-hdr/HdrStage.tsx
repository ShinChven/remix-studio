import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { cx, Icon, LoadingIndicator } from '../../../m3';

export type CompareMode = 'side' | 'split' | 'quad' | 'single';

export interface StageView {
  zoom: number;
  x: number;
  y: number;
}

export const FIT_VIEW: StageView = { zoom: 1, x: 0, y: 0 };
export const MIN_ZOOM = 1;
export const MAX_ZOOM = 8;

const HDR_STYLE = { dynamicRangeLimit: 'no-limit' } as CSSProperties;

function clampZoom(zoom: number) {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

/** The view after zooming to `nextZoom` while keeping the point `p` (relative to the pane center) still. */
export function zoomAround(view: StageView, nextZoom: number, p: { x: number; y: number } = { x: 0, y: 0 }): StageView {
  const zoom = clampZoom(nextZoom);
  if (zoom === MIN_ZOOM) return FIT_VIEW;
  const ratio = zoom / view.zoom;
  return { zoom, x: p.x - (p.x - view.x) * ratio, y: p.y - (p.y - view.y) * ratio };
}

export interface QuadTile {
  id: string;
  label: string;
  src: string | null;
  selected: boolean;
}

export interface HdrStageProps {
  mode: CompareMode;
  /** Phone width: side-by-side stacks the two images vertically. */
  narrow: boolean;
  /** Width over height of the image, so a stacked stage can hug it. */
  aspect: number;
  sdrSrc: string;
  /** Composed Ultra HDR image, or null while it is not ready (the SDR image shows instead). */
  hdrSrc: string | null;
  hdrLabel: string;
  busy: boolean;
  failed: boolean;
  showLabels: boolean;
  /** Show the SDR original in place of the HDR image (single view). */
  holdSdr: boolean;
  view: StageView;
  onViewChange: (update: (view: StageView) => StageView) => void;
  split: number;
  onSplitChange: (value: number) => void;
  quad: QuadTile[];
  quadBusy: boolean;
  onQuadPick: (id: string) => void;
}

/**
 * Pointer gestures shared by every pane: drag to pan, pinch or wheel to zoom around the pointer,
 * double-click to toggle 2×. In split view a drag at fit size moves the divider instead.
 */
function useViewport(
  view: StageView,
  onViewChange: HdrStageProps['onViewChange'],
  onPlainDrag?: (clientX: number, rect: DOMRect) => void,
) {
  const ref = useRef<HTMLDivElement>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ dist: number; mid: { x: number; y: number } } | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;

  // Wheel needs a non-passive listener to keep the page from scrolling.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const p = { x: e.clientX - rect.left - rect.width / 2, y: e.clientY - rect.top - rect.height / 2 };
      const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002));
      onViewChange((v) => zoomAround(v, v.zoom * factor, p));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [onViewChange]);

  const center = (rect: DOMRect, x: number, y: number) => ({ x: x - rect.left - rect.width / 2, y: y - rect.top - rect.height / 2 });

  const handlers = {
    onPointerDown: (e: PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if ((e.target as HTMLElement).closest('button, [role="slider"]')) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      gesture.current = null;
      if (pointers.current.size === 1 && onPlainDrag && viewRef.current.zoom === MIN_ZOOM) {
        onPlainDrag(e.clientX, e.currentTarget.getBoundingClientRect());
      }
    },
    onPointerMove: (e: PointerEvent<HTMLDivElement>) => {
      const prev = pointers.current.get(e.pointerId);
      if (!prev) return;
      const next = { x: e.clientX, y: e.clientY };
      pointers.current.set(e.pointerId, next);
      const rect = e.currentTarget.getBoundingClientRect();
      if (pointers.current.size >= 2) {
        const [a, b] = Array.from(pointers.current.values());
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        const mid = center(rect, (a.x + b.x) / 2, (a.y + b.y) / 2);
        const last = gesture.current;
        gesture.current = { dist, mid };
        if (!last || last.dist === 0) return;
        onViewChange((v) => {
          const zoomed = zoomAround(v, v.zoom * (dist / last.dist), mid);
          return zoomed.zoom === MIN_ZOOM ? zoomed : { ...zoomed, x: zoomed.x + mid.x - last.mid.x, y: zoomed.y + mid.y - last.mid.y };
        });
        return;
      }
      if (onPlainDrag && viewRef.current.zoom === MIN_ZOOM) {
        onPlainDrag(e.clientX, rect);
        return;
      }
      if (viewRef.current.zoom === MIN_ZOOM) return;
      onViewChange((v) => ({ ...v, x: v.x + next.x - prev.x, y: v.y + next.y - prev.y }));
    },
    onPointerUp: (e: PointerEvent<HTMLDivElement>) => {
      pointers.current.delete(e.pointerId);
      if (pointers.current.size < 2) gesture.current = null;
    },
    onPointerCancel: (e: PointerEvent<HTMLDivElement>) => {
      pointers.current.delete(e.pointerId);
      gesture.current = null;
    },
    onDoubleClick: (e: React.MouseEvent<HTMLDivElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const p = center(rect, e.clientX, e.clientY);
      onViewChange((v) => (v.zoom > MIN_ZOOM ? FIT_VIEW : zoomAround(v, 2, p)));
    },
  };
  return { ref, handlers };
}

function transformOf(view: StageView): CSSProperties {
  return { transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` };
}

/** The image's own width over height once it has loaded, so the stage matches it to the pixel; `fallback` until then. */
function useNaturalAspect(src: string, fallback: number) {
  const [loaded, setLoaded] = useState<{ src: string; aspect: number } | null>(null);
  useEffect(() => {
    let live = true;
    const img = new Image();
    img.onload = () => {
      if (live && img.naturalWidth > 0 && img.naturalHeight > 0) setLoaded({ src, aspect: img.naturalWidth / img.naturalHeight });
    };
    img.src = src;
    return () => {
      live = false;
    };
  }, [src]);
  return loaded?.src === src ? loaded.aspect : fallback;
}

function stageFrame({ mode, narrow, aspect }: Pick<HdrStageProps, 'mode' | 'narrow' | 'aspect'>) {
  // Side by side holds two images: next to each other twice as wide, stacked twice as tall.
  const ratio = mode === 'side' ? (narrow ? aspect / 2 : aspect * 2) : aspect;
  return {
    'data-narrow': narrow ? '' : undefined,
    style: { '--v2-hdr-aspect': ratio } as CSSProperties,
  };
}

function Tag({ children, tone, className }: { children: ReactNode; tone?: 'hdr'; className?: string }) {
  return (
    <span className={cx('v2-hdr-tag', className)} data-tone={tone}>
      {children}
    </span>
  );
}

function Pane({
  view,
  onViewChange,
  zoomed,
  children,
  label,
}: {
  view: StageView;
  onViewChange: HdrStageProps['onViewChange'];
  zoomed: boolean;
  children: ReactNode;
  label?: ReactNode;
}) {
  const { ref, handlers } = useViewport(view, onViewChange);
  return (
    <div ref={ref} className="v2-hdr-pane" data-zoomed={zoomed ? '' : undefined} {...handlers}>
      {children}
      {label}
    </div>
  );
}

export function HdrStage(props: HdrStageProps) {
  const aspect = useNaturalAspect(props.sdrSrc, props.aspect);
  return (
    <div className="v2-hdr-stage-wrap">
      <StageBody {...props} aspect={aspect} />
    </div>
  );
}

function StageBody(props: HdrStageProps) {
  const { t } = useTranslation();
  const { mode, sdrSrc, hdrSrc, view, onViewChange, showLabels, busy, failed } = props;
  const zoomed = view.zoom > MIN_ZOOM;
  const tf = transformOf(view);
  const hdrImage = hdrSrc ?? sdrSrc;
  const hdrStyle = hdrSrc ? { ...tf, ...HDR_STYLE } : tf;
  const frame = stageFrame(props);

  const status = busy ? (
    <span className="v2-hdr-stage__busy" role="status" aria-label={t('ultraHdr.previewing')}>
      <LoadingIndicator size={32} aria-hidden />
    </span>
  ) : failed ? (
    <Tag className="v2-hdr-tag--bottom">
      <Icon name="error" size={14} /> {t('ultraHdr.previewFailed')}
    </Tag>
  ) : null;

  if (mode === 'side') {
    return (
      <div className="v2-hdr-stage" data-mode="side" {...frame}>
        <Pane view={view} onViewChange={onViewChange} zoomed={zoomed} label={showLabels && <Tag>{t('ultraHdr.sdrOriginal')}</Tag>}>
          <img src={sdrSrc} alt={t('ultraHdr.sdrOriginal')} draggable={false} className="v2-hdr-img" style={tf} />
        </Pane>
        <Pane
          view={view}
          onViewChange={onViewChange}
          zoomed={zoomed}
          label={
            <>
              {showLabels && <Tag tone="hdr">{props.hdrLabel}</Tag>}
              {status}
            </>
          }
        >
          <img src={hdrImage} alt="Ultra HDR" draggable={false} className="v2-hdr-img" style={hdrStyle} />
        </Pane>
      </div>
    );
  }

  if (mode === 'split') return <SplitView {...props} tf={tf} hdrStyle={hdrStyle} hdrImage={hdrImage} status={status} />;

  if (mode === 'quad') {
    return (
      <div className="v2-hdr-stage" data-mode="quad" {...frame}>
        <div className="v2-hdr-pane" data-static="">
          <img src={sdrSrc} alt={t('ultraHdr.sdrOriginal')} draggable={false} className="v2-hdr-img" />
          {showLabels && <Tag>{t('ultraHdr.sdrOriginal')}</Tag>}
        </div>
        {props.quad.map((tile) => (
          <button
            key={tile.id}
            type="button"
            className="v2-hdr-pane v2-hdr-quad m3-focus-ring"
            data-selected={tile.selected ? '' : undefined}
            aria-pressed={tile.selected}
            onClick={() => props.onQuadPick(tile.id)}
          >
            <img src={tile.src ?? sdrSrc} alt={tile.label} draggable={false} className="v2-hdr-img" style={tile.src ? HDR_STYLE : undefined} />
            {showLabels && (
              <Tag tone="hdr">
                {tile.selected && <Icon name="check" size={14} />} {tile.label}
              </Tag>
            )}
            {props.quadBusy && !tile.src && (
              <span className="v2-hdr-stage__busy" aria-hidden>
                <LoadingIndicator size={32} aria-hidden />
              </span>
            )}
          </button>
        ))}
      </div>
    );
  }

  const showSdr = props.holdSdr;
  return (
    <div className="v2-hdr-stage" data-mode="single" {...frame}>
      <Pane
        view={view}
        onViewChange={onViewChange}
        zoomed={zoomed}
        label={
          <>
            {showLabels && <Tag tone={showSdr ? undefined : 'hdr'}>{showSdr ? t('ultraHdr.sdrOriginal') : props.hdrLabel}</Tag>}
            {!showSdr && status}
          </>
        }
      >
        <img
          src={showSdr ? sdrSrc : hdrImage}
          alt={showSdr ? t('ultraHdr.sdrOriginal') : 'Ultra HDR'}
          draggable={false}
          className="v2-hdr-img"
          style={showSdr ? tf : hdrStyle}
        />
      </Pane>
    </div>
  );
}

/**
 * Wipe comparison: SDR on the left of the divider, Ultra HDR on the right. Drag the divider (or,
 * at fit size, anywhere on the image) to move it; arrow keys move it when the handle has focus.
 */
function SplitView(props: HdrStageProps & { tf: CSSProperties; hdrStyle: CSSProperties; hdrImage: string; status: ReactNode }) {
  const {
  sdrSrc,
  hdrLabel,
  showLabels,
  view,
  onViewChange,
  split,
  onSplitChange,
  tf,
  hdrStyle,
  hdrImage,
  status,
  } = props;
  const { t } = useTranslation();
  const toPercent = (clientX: number, rect: DOMRect) => Math.min(100, Math.max(0, ((clientX - rect.left) / rect.width) * 100));
  const { ref, handlers } = useViewport(view, onViewChange, (clientX, rect) => onSplitChange(toPercent(clientX, rect)));
  const handleDrag = useRef(false);

  const onHandleDown = (e: PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    handleDrag.current = true;
  };
  const onHandleMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!handleDrag.current || !ref.current) return;
    onSplitChange(toPercent(e.clientX, ref.current.getBoundingClientRect()));
  };
  const onHandleUp = () => {
    handleDrag.current = false;
  };
  const onHandleKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 10 : 2;
    const next =
      e.key === 'ArrowLeft' ? split - step
      : e.key === 'ArrowRight' ? split + step
      : e.key === 'Home' ? 0
      : e.key === 'End' ? 100
      : null;
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    onSplitChange(Math.min(100, Math.max(0, next)));
  };

  return (
    <div className="v2-hdr-stage" data-mode="split" {...stageFrame(props)}>
      <div ref={ref} className="v2-hdr-pane" data-zoomed={view.zoom > MIN_ZOOM ? '' : undefined} data-split="" {...handlers}>
        <img src={hdrImage} alt="Ultra HDR" draggable={false} className="v2-hdr-img" style={hdrStyle} />
        <div className="v2-hdr-split__sdr" style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }} aria-hidden>
          <img src={sdrSrc} alt="" draggable={false} className="v2-hdr-img" style={tf} />
        </div>
        <div className="v2-hdr-split__line" style={{ left: `${split}%` }}>
          <div
            className="v2-hdr-split__handle m3-focus-ring"
            role="slider"
            tabIndex={0}
            aria-label={t('ultraHdr.splitHandle')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(split)}
            aria-orientation="horizontal"
            onPointerDown={onHandleDown}
            onPointerMove={onHandleMove}
            onPointerUp={onHandleUp}
            onPointerCancel={onHandleUp}
            onKeyDown={onHandleKey}
          >
            <Icon name="code" size={20} />
          </div>
        </div>
        {showLabels && (
          <>
            <Tag className="v2-hdr-tag--start" >{t('ultraHdr.sdrOriginal')}</Tag>
            <Tag tone="hdr" className="v2-hdr-tag--end">{hdrLabel}</Tag>
          </>
        )}
        {status}
      </div>
    </div>
  );
}
