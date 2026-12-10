/**
 * Annotation model and canvas rendering for the image editor.
 *
 * Every coordinate is in the image's natural pixel space. Sizes are chosen on a three-step scale in
 * screen pixels and stored with `unit` (image pixels per screen pixel when the annotation was made),
 * so an annotation looks the same size on screen whatever the image's resolution.
 */

export type AnnotationTool = 'rect' | 'ellipse' | 'arrow' | 'line' | 'pen' | 'highlighter' | 'text' | 'mosaic' | 'step';
export type EditorTool = 'select' | 'crop' | AnnotationTool;

export const ANNOTATION_TOOLS: readonly AnnotationTool[] = ['rect', 'ellipse', 'arrow', 'line', 'pen', 'highlighter', 'text', 'mosaic', 'step'];

/** Keyboard shortcut of each tool. */
export const TOOL_KEYS: Record<EditorTool, string> = {
  select: 'v',
  crop: 'c',
  rect: 'r',
  ellipse: 'o',
  arrow: 'a',
  line: 'l',
  pen: 'p',
  highlighter: 'h',
  text: 't',
  mosaic: 'm',
  step: 'n',
};

export const PALETTE = ['#FA3B36', '#FF9400', '#FFD400', '#33C759', '#007AFF', '#B052DE', '#1A1A1A', '#FFFFFF'] as const;

export type SizeLevel = 0 | 1 | 2;

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Annotation {
  tool: AnnotationTool;
  color: string;
  level: SizeLevel;
  /** Image pixels per screen pixel when the annotation was made. */
  unit: number;
  filled: boolean;
  mosaicBrush: boolean;
  /** Two points (start, end) for shapes; every sampled point for freehand strokes; one point for text and steps. */
  points: Point[];
  text: string;
}

export interface AnnotationStyle {
  color: string;
  level: SizeLevel;
  filled: boolean;
  mosaicBrush: boolean;
}

export const DEFAULT_STYLE: AnnotationStyle = { color: PALETTE[0], level: 1, filled: false, mosaicBrush: false };

/** Stroke width; for a step number, the radius of its badge. */
export function lineWidth(a: Pick<Annotation, 'tool' | 'level' | 'unit'>): number {
  const table = a.tool === 'highlighter' ? [12, 20, 30] : a.tool === 'mosaic' ? [16, 28, 44] : a.tool === 'step' ? [11, 14, 18] : [2, 4, 7];
  return table[a.level] * a.unit;
}

export function fontSize(a: Pick<Annotation, 'level' | 'unit'>): number {
  return [16, 22, 32][a.level] * a.unit;
}

export function isFreehand(a: Pick<Annotation, 'tool' | 'mosaicBrush'>): boolean {
  return a.tool === 'pen' || a.tool === 'highlighter' || (a.tool === 'mosaic' && a.mosaicBrush);
}

/** Tools whose shape is the box between two corners and can be resized by eight handles. */
export function isBoxShape(a: Pick<Annotation, 'tool' | 'mosaicBrush'>): boolean {
  return a.tool === 'rect' || a.tool === 'ellipse' || (a.tool === 'mosaic' && !a.mosaicBrush);
}

export function rectFromPoints(a: Point, b: Point): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}

export function shapeRect(a: Annotation): Rect {
  const first = a.points[0];
  const last = a.points[a.points.length - 1];
  if (!first || !last) return { x: 0, y: 0, w: 0, h: 0 };
  return rectFromPoints(first, last);
}

export function inset(r: Rect, d: number): Rect {
  return { x: r.x + d, y: r.y + d, w: r.w - d * 2, h: r.h - d * 2 };
}

export function contains(r: Rect, p: Point): boolean {
  return p.x >= r.x && p.y >= r.y && p.x <= r.x + r.w && p.y <= r.y + r.h;
}

export function isValid(a: Annotation): boolean {
  if (a.tool === 'text') return a.text.trim().length > 0;
  if (a.tool === 'step') return a.points.length > 0;
  if (isFreehand(a)) return a.points.length > 1;
  const first = a.points[0];
  const last = a.points[a.points.length - 1];
  if (!first || !last) return false;
  return Math.hypot(first.x - last.x, first.y - last.y) > 3 * a.unit;
}

export type MeasureText = (text: string, size: number) => { width: number; height: number };

export function bounds(a: Annotation, measure: MeasureText): Rect {
  const lw = lineWidth(a);
  const p = a.points[0] ?? { x: 0, y: 0 };
  if (a.tool === 'text') {
    const size = measure(a.text, fontSize(a));
    return { x: p.x, y: p.y, w: size.width, h: size.height };
  }
  if (a.tool === 'step') return { x: p.x - lw, y: p.y - lw, w: lw * 2, h: lw * 2 };
  if (a.tool === 'mosaic' && !a.mosaicBrush) return shapeRect(a);
  if (isFreehand(a)) {
    const xs = a.points.map((q) => q.x);
    const ys = a.points.map((q) => q.y);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    return inset({ x: minX, y: minY, w: Math.max(...xs) - minX, h: Math.max(...ys) - minY }, -lw / 2);
  }
  return inset(shapeRect(a), -lw / 2);
}

/** Distance from `p` to the segment `a`–`b`. */
export function segmentDistance(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** Whether a press at `p` lands on the annotation. `unit` is image pixels per screen pixel now. */
export function hitTest(a: Annotation, p: Point, unit: number, measure: MeasureText): boolean {
  const lw = lineWidth(a);
  const tolerance = Math.max(6 * unit, lw / 2 + 3 * unit);
  switch (a.tool) {
    case 'line':
    case 'arrow': {
      const first = a.points[0];
      const last = a.points[a.points.length - 1];
      return !!first && !!last && segmentDistance(p, first, last) <= tolerance;
    }
    case 'rect':
    case 'ellipse': {
      if (a.filled) return contains(inset(bounds(a, measure), -3 * unit), p);
      const r = shapeRect(a);
      const inner = inset(r, tolerance);
      return contains(inset(r, -tolerance), p) && (inner.w <= 0 || inner.h <= 0 || !contains(inner, p));
    }
    case 'pen':
    case 'highlighter':
      for (let i = 1; i < a.points.length; i++) if (segmentDistance(p, a.points[i - 1], a.points[i]) <= tolerance) return true;
      return false;
    default:
      return contains(inset(bounds(a, measure), -4 * unit), p);
  }
}

/** Index of the topmost annotation under `p`, or -1. */
export function hitAnnotation(list: readonly Annotation[], p: Point, unit: number, measure: MeasureText): number {
  for (let i = list.length - 1; i >= 0; i--) if (hitTest(list[i], p, unit, measure)) return i;
  return -1;
}

export function moveAnnotation(a: Annotation, dx: number, dy: number): Annotation {
  return { ...a, points: a.points.map((q) => ({ x: q.x + dx, y: q.y + dy })) };
}

/** Shift-drag: squares and circles for boxes, 45° steps for lines. */
export function constrain(from: Point, to: Point, tool: AnnotationTool | 'crop'): Point {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (tool === 'rect' || tool === 'ellipse' || tool === 'mosaic' || tool === 'crop') {
    const d = Math.max(Math.abs(dx), Math.abs(dy));
    return { x: from.x + (dx < 0 ? -d : d), y: from.y + (dy < 0 ? -d : d) };
  }
  const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  const len = Math.hypot(dx, dy);
  return { x: from.x + Math.cos(angle) * len, y: from.y + Math.sin(angle) * len };
}

export type BoxHandle = 'tl' | 't' | 'tr' | 'r' | 'br' | 'b' | 'bl' | 'l';
export const BOX_HANDLES: readonly BoxHandle[] = ['tl', 't', 'tr', 'r', 'br', 'b', 'bl', 'l'];

export function boxHandlePoint(r: Rect, h: BoxHandle): Point {
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const right = r.x + r.w;
  const bottom = r.y + r.h;
  switch (h) {
    case 'tl':
      return { x: r.x, y: r.y };
    case 't':
      return { x: cx, y: r.y };
    case 'tr':
      return { x: right, y: r.y };
    case 'r':
      return { x: right, y: cy };
    case 'br':
      return { x: right, y: bottom };
    case 'b':
      return { x: cx, y: bottom };
    case 'bl':
      return { x: r.x, y: bottom };
    case 'l':
      return { x: r.x, y: cy };
  }
}

/** The box after dragging handle `h` to `p`; dragging past the opposite edge flips it. */
export function resizeRect(r: Rect, h: BoxHandle, p: Point): Rect {
  let minX = r.x;
  let minY = r.y;
  let maxX = r.x + r.w;
  let maxY = r.y + r.h;
  if (h === 'tl' || h === 'l' || h === 'bl') minX = p.x;
  if (h === 'tr' || h === 'r' || h === 'br') maxX = p.x;
  if (h === 'tl' || h === 't' || h === 'tr') minY = p.y;
  if (h === 'bl' || h === 'b' || h === 'br') maxY = p.y;
  return rectFromPoints({ x: minX, y: minY }, { x: maxX, y: maxY });
}

export type AnnotationHandle = { kind: 'box'; handle: BoxHandle } | { kind: 'endpoint'; first: boolean };

export function annotationHandles(a: Annotation): { handle: AnnotationHandle; at: Point }[] {
  if (a.tool === 'line' || a.tool === 'arrow') {
    const first = a.points[0];
    const last = a.points[a.points.length - 1];
    if (!first || !last) return [];
    return [
      { handle: { kind: 'endpoint', first: true }, at: first },
      { handle: { kind: 'endpoint', first: false }, at: last },
    ];
  }
  if (!isBoxShape(a)) return [];
  const r = shapeRect(a);
  return BOX_HANDLES.map((h) => ({ handle: { kind: 'box', handle: h } as AnnotationHandle, at: boxHandlePoint(r, h) }));
}

/** Apply a handle drag to a copy of `orig`. */
export function dragHandle(orig: Annotation, handle: AnnotationHandle, p: Point, shift: boolean): Annotation {
  if (handle.kind === 'box') {
    const r = resizeRect(shapeRect(orig), handle.handle, p);
    return { ...orig, points: [{ x: r.x, y: r.y }, { x: r.x + r.w, y: r.y + r.h }] };
  }
  const first = orig.points[0];
  const last = orig.points[orig.points.length - 1];
  const anchor = handle.first ? last : first;
  const end = shift ? constrain(anchor, p, orig.tool) : p;
  const points = [...orig.points];
  points[handle.first ? 0 : points.length - 1] = end;
  return { ...orig, points };
}

/** Step badges are numbered by their order among the steps, so deleting one renumbers the rest. */
export function stepNumbers(list: readonly Annotation[]): number[] {
  let n = 0;
  return list.map((a) => (a.tool === 'step' ? ++n : 0));
}

/** Re-style an annotation the way picking a colour or a size does while it is selected. */
export function restyle(a: Annotation, style: AnnotationStyle): Annotation {
  const next = { ...a, filled: style.filled };
  if (a.tool !== 'mosaic') next.color = style.color;
  if (a.tool !== 'mosaic' || a.mosaicBrush) next.level = style.level;
  return next;
}

/** Text drawn on light colours (white, yellow) is dark; otherwise white. */
export function isLightColor(hex: string): boolean {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) return false;
  const lin = (v: string) => {
    const c = parseInt(v, 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(m[1]) + 0.7152 * lin(m[2]) + 0.0722 * lin(m[3]) > 0.5;
}

/** Edge of the mosaic squares, in image pixels. */
export function mosaicBlock(width: number, height: number): number {
  return Math.max(6, Math.round(Math.max(width, height) / 110));
}

export function textFont(size: number, family: string): string {
  return `600 ${size}px ${family}`;
}

/** A path through the points, smoothed with quadratic curves through their midpoints. */
export function smoothPath(ctx: CanvasRenderingContext2D, pts: readonly Point[]): void {
  ctx.beginPath();
  const first = pts[0];
  if (!first) return;
  ctx.moveTo(first.x, first.y);
  if (pts.length < 3) {
    const end = pts[1] ?? first;
    ctx.lineTo(end.x, end.y);
    return;
  }
  for (let i = 1; i < pts.length - 1; i++) {
    const mid = { x: (pts[i].x + pts[i + 1].x) / 2, y: (pts[i].y + pts[i + 1].y) / 2 };
    ctx.quadraticCurveTo(pts[i].x, pts[i].y, mid.x, mid.y);
  }
  const last = pts[pts.length - 1];
  ctx.lineTo(last.x, last.y);
}

function drawArrow(ctx: CanvasRenderingContext2D, s: Point, e: Point, w: number, color: string, unit: number): void {
  const dx = e.x - s.x;
  const dy = e.y - s.y;
  const len = Math.hypot(dx, dy);
  if (len <= 1) return;
  const ux = dx / len;
  const uy = dy / len;
  const head = Math.min(Math.max(12 * unit, w * 3.8), len * 0.8);
  const half = head * 0.48;
  const base = { x: e.x - ux * head, y: e.y - uy * head };
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = w;
  ctx.beginPath();
  ctx.moveTo(s.x, s.y);
  ctx.lineTo(e.x - ux * head * 0.7, e.y - uy * head * 0.7);
  ctx.stroke();
  ctx.lineWidth = unit;
  ctx.beginPath();
  ctx.moveTo(e.x, e.y);
  ctx.lineTo(base.x - uy * half, base.y + ux * half);
  ctx.lineTo(base.x + uy * half, base.y - ux * half);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
}

export interface RenderEnv {
  /** The pixelated copy of the base image, drawn at the image's origin. Needed for mosaics. */
  mosaic: CanvasImageSource | null;
  fontFamily: string;
}

export function drawAnnotation(ctx: CanvasRenderingContext2D, a: Annotation, stepNumber: number, env: RenderEnv): void {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const lw = lineWidth(a);
  const r = shapeRect(a);
  switch (a.tool) {
    case 'rect':
      if (a.filled) {
        ctx.fillStyle = a.color;
        ctx.fillRect(r.x, r.y, r.w, r.h);
      } else {
        ctx.strokeStyle = a.color;
        ctx.lineWidth = lw;
        ctx.beginPath();
        ctx.roundRect(r.x, r.y, r.w, r.h, Math.min(2 * a.unit, r.w / 2, r.h / 2));
        ctx.stroke();
      }
      break;
    case 'ellipse':
      ctx.beginPath();
      ctx.ellipse(r.x + r.w / 2, r.y + r.h / 2, r.w / 2, r.h / 2, 0, 0, Math.PI * 2);
      if (a.filled) {
        ctx.fillStyle = a.color;
        ctx.fill();
      } else {
        ctx.strokeStyle = a.color;
        ctx.lineWidth = lw;
        ctx.stroke();
      }
      break;
    case 'line': {
      const s = a.points[0];
      const e = a.points[a.points.length - 1];
      if (!s || !e) break;
      ctx.strokeStyle = a.color;
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.moveTo(s.x, s.y);
      ctx.lineTo(e.x, e.y);
      ctx.stroke();
      break;
    }
    case 'arrow': {
      const s = a.points[0];
      const e = a.points[a.points.length - 1];
      if (s && e) drawArrow(ctx, s, e, lw, a.color, a.unit);
      break;
    }
    case 'pen':
      ctx.strokeStyle = a.color;
      ctx.lineWidth = lw;
      smoothPath(ctx, a.points);
      ctx.stroke();
      break;
    case 'highlighter':
      ctx.globalCompositeOperation = 'multiply';
      ctx.globalAlpha = 0.45;
      ctx.lineCap = 'square';
      ctx.strokeStyle = a.color;
      ctx.lineWidth = lw;
      smoothPath(ctx, a.points);
      ctx.stroke();
      break;
    case 'text': {
      const p = a.points[0];
      if (!p) break;
      ctx.font = textFont(fontSize(a), env.fontFamily);
      ctx.textBaseline = 'top';
      ctx.shadowColor = 'rgba(0, 0, 0, 0.25)';
      ctx.shadowOffsetY = a.unit;
      ctx.shadowBlur = 1.5 * a.unit;
      ctx.fillStyle = a.color;
      ctx.fillText(a.text, p.x, p.y);
      break;
    }
    case 'step': {
      const p = a.points[0];
      if (!p) break;
      ctx.shadowColor = 'rgba(0, 0, 0, 0.3)';
      ctx.shadowOffsetY = a.unit;
      ctx.shadowBlur = 3 * a.unit;
      ctx.fillStyle = a.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, lw, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = Math.max(1.5 * a.unit, lw * 0.12);
      ctx.beginPath();
      ctx.arc(p.x, p.y, lw - ctx.lineWidth / 2, 0, Math.PI * 2);
      ctx.stroke();
      ctx.font = `700 ${lw * (stepNumber >= 10 ? 0.95 : 1.15)}px ${env.fontFamily}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = isLightColor(a.color) ? '#000000' : '#FFFFFF';
      ctx.fillText(String(stepNumber), p.x, p.y + lw * 0.05);
      break;
    }
    case 'mosaic': {
      if (!env.mosaic) break;
      const pattern = ctx.createPattern(env.mosaic, 'no-repeat');
      if (!pattern) break;
      if (a.mosaicBrush) {
        ctx.strokeStyle = pattern;
        ctx.lineWidth = lw;
        smoothPath(ctx, a.points);
        ctx.stroke();
      } else {
        ctx.fillStyle = pattern;
        ctx.fillRect(r.x, r.y, r.w, r.h);
      }
      break;
    }
  }
  ctx.restore();
}

export function drawAnnotations(ctx: CanvasRenderingContext2D, list: readonly Annotation[], env: RenderEnv, draft?: Annotation | null): void {
  const numbers = stepNumbers(list);
  list.forEach((a, i) => drawAnnotation(ctx, a, numbers[i], env));
  if (draft) drawAnnotation(ctx, draft, numbers.filter(Boolean).length + 1, env);
}
