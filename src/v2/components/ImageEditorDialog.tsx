import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Dialog, Icon, IconButton, LoadingIndicator, Text, Toolbar } from '../../m3';
import {
  ANNOTATION_TOOLS,
  type Annotation,
  type AnnotationHandle,
  type AnnotationStyle,
  type AnnotationTool,
  annotationHandles,
  BOX_HANDLES,
  type BoxHandle,
  boxHandlePoint,
  bounds,
  constrain,
  contains,
  DEFAULT_STYLE,
  dragHandle,
  drawAnnotations,
  type EditorTool,
  fontSize,
  hitAnnotation,
  isBoxShape,
  isFreehand,
  isValid,
  type MeasureText,
  mosaicBlock,
  moveAnnotation,
  PALETTE,
  type Point,
  type Rect,
  rectFromPoints,
  resizeRect,
  restyle,
  type SizeLevel,
  shapeRect,
  textFont,
  TOOL_KEYS,
} from '../lib/imageAnnotations';

interface ImageEditorModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSave: (base64: string) => Promise<void>;
  imageUrl: string;
}

/** The image being edited: a base bitmap and the annotations on it, still editable. */
interface Doc {
  base: HTMLImageElement | HTMLCanvasElement;
  width: number;
  height: number;
  annotations: Annotation[];
}

type Drag =
  | { kind: 'draw' }
  | { kind: 'move'; index: number; start: Point; orig: Annotation; snapshot: Doc }
  | { kind: 'handle'; index: number; handle: AnnotationHandle; orig: Annotation; snapshot: Doc }
  | { kind: 'crop-new'; start: Point }
  | { kind: 'crop-move'; start: Point; orig: Rect }
  | { kind: 'crop-resize'; handle: BoxHandle; orig: Rect };

interface TextEdit {
  origin: Point;
  value: string;
  color: string;
  level: SizeLevel;
  unit: number;
  /** Index of the text annotation being changed; absent for new text. */
  index?: number;
}

const TOOL_ICONS: Record<EditorTool, string> = {
  select: 'arrow_selector_tool',
  crop: 'crop',
  rect: 'rectangle',
  ellipse: 'circle',
  arrow: 'arrow_outward',
  line: 'diagonal_line',
  pen: 'stylus',
  highlighter: 'ink_highlighter',
  text: 'title',
  mosaic: 'blur_on',
  step: 'counter_1',
};

const SIZE_DOTS = [4, 7, 11] as const;
const STYLE_KEY = 'v2.imageEditor.style';
const HANDLE_SIZE = 8;

function loadStyle(): AnnotationStyle {
  try {
    const raw = JSON.parse(localStorage.getItem(STYLE_KEY) || 'null') as Partial<AnnotationStyle> | null;
    if (!raw) return DEFAULT_STYLE;
    return {
      color: PALETTE.includes(raw.color as (typeof PALETTE)[number]) ? (raw.color as string) : DEFAULT_STYLE.color,
      level: raw.level === 0 || raw.level === 1 || raw.level === 2 ? raw.level : DEFAULT_STYLE.level,
      filled: raw.filled === true,
      mosaicBrush: raw.mosaicBrush === true,
    };
  } catch {
    return DEFAULT_STYLE;
  }
}

function saveStyle(style: AnnotationStyle) {
  try {
    localStorage.setItem(STYLE_KEY, JSON.stringify(style));
  } catch {
    // The style then lasts for this visit only.
  }
}

function makeCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

/** The base image pixelated into squares; mosaics paint from it. */
function pixelate(doc: Doc): HTMLCanvasElement {
  const block = mosaicBlock(doc.width, doc.height);
  const small = makeCanvas(Math.ceil(doc.width / block), Math.ceil(doc.height / block));
  const smallCtx = small.getContext('2d');
  smallCtx?.drawImage(doc.base, 0, 0, small.width, small.height);
  const out = makeCanvas(doc.width, doc.height);
  const ctx = out.getContext('2d');
  if (ctx) {
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(small, 0, 0, small.width * block, small.height * block);
  }
  return out;
}

function roundRect(r: Rect, doc: Doc): Rect {
  const x = Math.max(0, Math.round(r.x));
  const y = Math.max(0, Math.round(r.y));
  return { x, y, w: Math.max(1, Math.min(doc.width - x, Math.round(r.w))), h: Math.max(1, Math.min(doc.height - y, Math.round(r.h))) };
}

/** Fade the edge of each scrolling row that has more content past it. */
function useEdgeFade(rootRef: React.RefObject<HTMLElement | null>, selector: string, active: boolean) {
  useEffect(() => {
    const root = rootRef.current;
    if (!root || !active) return;
    const rows = [...root.querySelectorAll<HTMLElement>(selector)];
    const update = () =>
      rows.forEach((el) => {
        const start = el.scrollLeft > 1;
        const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
        if (start || end) el.dataset.fade = start && end ? 'both' : start ? 'start' : 'end';
        else delete el.dataset.fade;
      });
    update();
    const resize = new ResizeObserver(update);
    const mutate = new MutationObserver(update);
    rows.forEach((el) => {
      el.addEventListener('scroll', update, { passive: true });
      resize.observe(el);
      mutate.observe(el, { childList: true, subtree: true });
    });
    return () => {
      resize.disconnect();
      mutate.disconnect();
      rows.forEach((el) => el.removeEventListener('scroll', update));
    };
  }, [rootRef, selector, active]);
}

function cursorFor(handle: BoxHandle): string {
  return handle === 't' || handle === 'b' ? 'ns-resize' : handle === 'l' || handle === 'r' ? 'ew-resize' : handle === 'tl' || handle === 'br' ? 'nwse-resize' : 'nesw-resize';
}

/** Crop, mark up and blur a reference image, then save it as a new upload. */
export function ImageEditorDialog({ isOpen, onClose, onSave, imageUrl }: ImageEditorModalProps) {
  const { t } = useTranslation();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textInputRef = useRef<HTMLInputElement>(null);
  const originalRef = useRef<HTMLImageElement | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const [doc, setDoc] = useState<Doc | null>(null);
  const [past, setPast] = useState<Doc[]>([]);
  const [future, setFuture] = useState<Doc[]>([]);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [tool, setToolState] = useState<EditorTool>('select');
  const [style, setStyleState] = useState<AnnotationStyle>(loadStyle);
  const [selected, setSelected] = useState<number | null>(null);
  const [draft, setDraftState] = useState<Annotation | null>(null);
  const [crop, setCropState] = useState<Rect | null>(null);
  const [textEdit, setTextEditState] = useState<TextEdit | null>(null);
  const [unit, setUnit] = useState(1);

  // Event handlers read and write these synchronously, so two changes in one event never see stale state.
  const docRef = useRef<Doc | null>(doc);
  docRef.current = doc;
  const textRef = useRef<TextEdit | null>(textEdit);
  textRef.current = textEdit;
  const dragRef = useRef<Drag | null>(null);
  const draftRef = useRef<Annotation | null>(draft);
  const cropRef = useRef<Rect | null>(crop);
  const setDraft = (next: Annotation | null) => {
    draftRef.current = next;
    setDraftState(next);
  };
  const setCrop = (next: Rect | null) => {
    cropRef.current = next;
    setCropState(next);
  };

  const fontFamily = useMemo(() => (isOpen ? getComputedStyle(document.body).fontFamily || 'sans-serif' : 'sans-serif'), [isOpen]);
  const accent = useMemo(() => (isOpen ? getComputedStyle(document.body).getPropertyValue('--md-sys-color-primary').trim() || '#6750A4' : '#6750A4'), [isOpen]);
  const measureCtx = useMemo(() => (typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d')), []);
  const measure: MeasureText = (text, size) => {
    if (!measureCtx) return { width: text.length * size * 0.6, height: size * 1.2 };
    measureCtx.font = textFont(size, fontFamily);
    return { width: measureCtx.measureText(text).width, height: size * 1.2 };
  };
  const mosaic = useMemo(() => (doc ? pixelate(doc) : null), [doc?.base]); // eslint-disable-line react-hooks/exhaustive-deps

  // Load the image whenever the dialog opens.
  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setDoc(null);
    setPast([]);
    setFuture([]);
    setLoadError(false);
    setSelected(null);
    setDraft(null);
    setCrop(null);
    setTextEditState(null);
    setToolState('select');
    dragRef.current = null;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (cancelled) return;
      originalRef.current = img;
      setDoc({ base: img, width: img.naturalWidth, height: img.naturalHeight, annotations: [] });
    };
    img.onerror = () => !cancelled && setLoadError(true);
    img.src = imageUrl;
    return () => {
      cancelled = true;
    };
  }, [isOpen, imageUrl]);

  // Track how many image pixels one screen pixel covers.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !doc) return;
    const update = () => canvas.clientWidth > 0 && setUnit(canvas.width / canvas.clientWidth);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [doc?.width, doc?.height]); // eslint-disable-line react-hooks/exhaustive-deps

  // Paint.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !doc) return;
    if (canvas.width !== doc.width) canvas.width = doc.width;
    if (canvas.height !== doc.height) canvas.height = doc.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, doc.width, doc.height);
    ctx.drawImage(doc.base, 0, 0);
    const shown = textEdit?.index !== undefined ? doc.annotations.map((a, i) => (i === textEdit.index ? { ...a, text: '' } : a)) : doc.annotations;
    drawAnnotations(ctx, shown, { mosaic, fontFamily }, draft);

    const handleBox = (p: Point) => {
      const s = HANDLE_SIZE * unit;
      ctx.fillStyle = '#FFFFFF';
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.5 * unit;
      ctx.fillRect(p.x - s / 2, p.y - s / 2, s, s);
      ctx.strokeRect(p.x - s / 2, p.y - s / 2, s, s);
    };

    const a = selected !== null ? doc.annotations[selected] : undefined;
    if (a && textEdit?.index !== selected) {
      ctx.save();
      const handles = annotationHandles(a);
      ctx.strokeStyle = accent;
      ctx.lineWidth = unit;
      if (isBoxShape(a)) {
        const r = shapeRect(a);
        ctx.strokeRect(r.x, r.y, r.w, r.h);
      } else if (handles.length === 0) {
        const r = bounds(a, measure);
        ctx.setLineDash([4 * unit, 3 * unit]);
        ctx.strokeRect(r.x - 3 * unit, r.y - 3 * unit, r.w + 6 * unit, r.h + 6 * unit);
        ctx.setLineDash([]);
      }
      handles.forEach((h) => handleBox(h.at));
      ctx.restore();
    }

    if (crop && tool === 'crop') {
      ctx.save();
      ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
      ctx.beginPath();
      ctx.rect(0, 0, doc.width, doc.height);
      ctx.rect(crop.x, crop.y, crop.w, crop.h);
      ctx.fill('evenodd');
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
      ctx.lineWidth = unit;
      ctx.beginPath();
      for (const f of [1 / 3, 2 / 3]) {
        ctx.moveTo(crop.x + crop.w * f, crop.y);
        ctx.lineTo(crop.x + crop.w * f, crop.y + crop.h);
        ctx.moveTo(crop.x, crop.y + crop.h * f);
        ctx.lineTo(crop.x + crop.w, crop.y + crop.h * f);
      }
      ctx.stroke();
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 1.5 * unit;
      ctx.strokeRect(crop.x, crop.y, crop.w, crop.h);
      BOX_HANDLES.forEach((h) => handleBox(boxHandlePoint(crop, h)));
      ctx.restore();
    }
  });

  useEffect(() => {
    if (textEdit) textInputRef.current?.focus();
  }, [textEdit !== null]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- history

  const commit = (next: Doc) => {
    const prev = docRef.current;
    if (prev) setPast((p) => [...p, prev]);
    setFuture([]);
    docRef.current = next;
    setDoc(next);
  };

  const pushSnapshot = (snapshot: Doc) => {
    setPast((p) => [...p, snapshot]);
    setFuture([]);
  };

  const setLive = (next: Doc) => {
    docRef.current = next;
    setDoc(next);
  };

  const resetTransient = () => {
    dragRef.current = null;
    setDraft(null);
    setSelected(null);
    setCrop(null);
  };

  const undo = () => {
    if (textRef.current) return cancelText();
    const prev = past[past.length - 1];
    const current = docRef.current;
    if (!prev || !current) return;
    setPast(past.slice(0, -1));
    setFuture([...future, current]);
    setLive(prev);
    resetTransient();
  };

  const redo = () => {
    if (textRef.current) return;
    const next = future[future.length - 1];
    const current = docRef.current;
    if (!next || !current) return;
    setFuture(future.slice(0, -1));
    setPast([...past, current]);
    setLive(next);
    resetTransient();
  };

  // ---- text

  const setTextEdit = (next: TextEdit | null) => {
    textRef.current = next;
    setTextEditState(next);
  };

  const commitText = () => {
    const edit = textRef.current;
    const d = docRef.current;
    if (!edit || !d) return;
    setTextEdit(null);
    const text = edit.value.trim() ? edit.value : '';
    if (edit.index !== undefined) {
      const orig = d.annotations[edit.index];
      if (!orig) return;
      if (!text) {
        commit({ ...d, annotations: d.annotations.filter((_, i) => i !== edit.index) });
        setSelected(null);
      } else if (text !== orig.text || edit.color !== orig.color || edit.level !== orig.level) {
        commit({ ...d, annotations: d.annotations.map((a, i) => (i === edit.index ? { ...a, text, color: edit.color, level: edit.level } : a)) });
      }
      return;
    }
    if (!text) return;
    const a: Annotation = { tool: 'text', color: edit.color, level: edit.level, unit: edit.unit, filled: false, mosaicBrush: false, points: [edit.origin], text };
    commit({ ...d, annotations: [...d.annotations, a] });
  };

  const cancelText = () => setTextEdit(null);

  const editText = (index: number) => {
    const a = docRef.current?.annotations[index];
    if (!a || a.tool !== 'text') return;
    dragRef.current = null;
    setSelected(index);
    setTextEdit({ origin: a.points[0], value: a.text, color: a.color, level: a.level, unit: a.unit, index });
  };

  // ---- tools and style

  const setTool = (next: EditorTool) => {
    commitText();
    dragRef.current = null;
    setDraft(null);
    setSelected(null);
    if (next !== 'crop') setCrop(null);
    setToolState(next);
  };

  const selectedAnnotation = selected !== null ? doc?.annotations[selected] : undefined;

  const applyStyle = (change: Partial<AnnotationStyle>) => {
    const next = { ...style, ...change };
    setStyleState(next);
    saveStyle(next);
    const edit = textRef.current;
    if (edit) {
      setTextEdit({ ...edit, color: next.color, level: next.level });
      return;
    }
    const d = docRef.current;
    if (d && selectedAnnotation && selected !== null) {
      const own = { color: selectedAnnotation.color, level: selectedAnnotation.level, filled: selectedAnnotation.filled, mosaicBrush: selectedAnnotation.mosaicBrush };
      const updated = restyle(selectedAnnotation, { ...own, ...change });
      if (JSON.stringify(updated) !== JSON.stringify(selectedAnnotation)) commit({ ...d, annotations: d.annotations.map((a, i) => (i === selected ? updated : a)) });
    }
  };

  const deleteSelected = () => {
    const d = docRef.current;
    if (!d || selected === null || !d.annotations[selected]) return;
    commit({ ...d, annotations: d.annotations.filter((_, i) => i !== selected) });
    setSelected(null);
  };

  const clearAnnotations = () => {
    const d = docRef.current;
    if (!d || d.annotations.length === 0) return;
    setTextEdit(null);
    commit({ ...d, annotations: [] });
    setSelected(null);
  };

  const resetOriginal = () => {
    const img = originalRef.current;
    if (!img) return;
    setTextEdit(null);
    commit({ base: img, width: img.naturalWidth, height: img.naturalHeight, annotations: [] });
    resetTransient();
  };

  /** Crop the base image and shift the annotations with it, so they stay editable. */
  const applyCrop = () => {
    const d = docRef.current;
    const box = cropRef.current;
    if (!d || !box) return;
    const r = roundRect(box, d);
    setCrop(null);
    if (r.x === 0 && r.y === 0 && r.w === d.width && r.h === d.height) return;
    const base = makeCanvas(r.w, r.h);
    base.getContext('2d')?.drawImage(d.base, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
    commit({ base, width: r.w, height: r.h, annotations: d.annotations.map((a) => moveAnnotation(a, -r.x, -r.y)) });
    setSelected(null);
  };

  const nudge = (dx: number, dy: number) => {
    const d = docRef.current;
    if (!d || selected === null || !d.annotations[selected]) return;
    commit({ ...d, annotations: d.annotations.map((a, i) => (i === selected ? moveAnnotation(a, dx * unit, dy * unit) : a)) });
  };

  // ---- pointer

  const toImage = (e: ReactPointerEvent | React.MouseEvent): Point => {
    const canvas = canvasRef.current!;
    const r = canvas.getBoundingClientRect();
    const sx = canvas.width / r.width;
    const sy = canvas.height / r.height;
    return {
      x: Math.min(Math.max(0, (e.clientX - r.left) * sx), canvas.width),
      y: Math.min(Math.max(0, (e.clientY - r.top) * sy), canvas.height),
    };
  };

  const near = (p: Point, q: Point, touch: boolean) => {
    const reach = (touch ? 14 : HANDLE_SIZE / 2 + 5) * unit;
    return Math.abs(p.x - q.x) <= reach && Math.abs(p.y - q.y) <= reach;
  };

  const cropHandleAt = (p: Point, touch: boolean) => (crop ? BOX_HANDLES.find((h) => near(p, boxHandlePoint(crop, h), touch)) : undefined);

  const annotationHandleAt = (p: Point, touch: boolean) => {
    const a = selected !== null ? docRef.current?.annotations[selected] : undefined;
    return a ? annotationHandles(a).find((h) => near(p, h.at, touch))?.handle : undefined;
  };

  const newAnnotation = (kind: AnnotationTool, p: Point): Annotation => ({
    tool: kind,
    color: style.color,
    level: style.level,
    unit,
    filled: style.filled,
    mosaicBrush: style.mosaicBrush,
    points: [p],
    text: '',
  });

  const onPointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const d = docRef.current;
    if (!d || e.button !== 0) return;
    if (textRef.current) {
      commitText();
      return;
    }
    const p = toImage(e);
    const touch = e.pointerType === 'touch';
    e.currentTarget.setPointerCapture(e.pointerId);

    if (tool === 'crop') {
      const h = cropHandleAt(p, touch);
      if (crop && h) dragRef.current = { kind: 'crop-resize', handle: h, orig: crop };
      else if (crop && contains(crop, p)) dragRef.current = { kind: 'crop-move', start: p, orig: crop };
      else {
        dragRef.current = { kind: 'crop-new', start: p };
        setCrop(null);
      }
      return;
    }

    const handle = annotationHandleAt(p, touch);
    if (handle && selected !== null) {
      dragRef.current = { kind: 'handle', index: selected, handle, orig: d.annotations[selected], snapshot: d };
      return;
    }
    const hit = hitAnnotation(d.annotations, p, unit, measure);
    if (hit >= 0) {
      setSelected(hit);
      dragRef.current = { kind: 'move', index: hit, start: p, orig: d.annotations[hit], snapshot: d };
      e.currentTarget.style.cursor = 'grabbing';
      return;
    }
    setSelected(null);
    if (tool === 'select') return;
    if (tool === 'text') {
      setTextEdit({ origin: p, value: '', color: style.color, level: style.level, unit });
      return;
    }
    if (tool === 'step') {
      commit({ ...d, annotations: [...d.annotations, newAnnotation('step', p)] });
      return;
    }
    const a = newAnnotation(tool, p);
    if (!isFreehand(a)) a.points.push(p);
    setDraft(a);
    dragRef.current = { kind: 'draw' };
  };

  const updateCursor = (canvas: HTMLCanvasElement, p: Point, touch: boolean) => {
    const d = docRef.current;
    if (!d) return;
    let cursor = tool === 'select' ? 'default' : tool === 'text' ? 'text' : 'crosshair';
    if (tool === 'crop') {
      const h = cropHandleAt(p, touch);
      if (h) cursor = cursorFor(h);
      else if (crop && contains(crop, p)) cursor = 'move';
    } else {
      const h = annotationHandleAt(p, touch);
      if (h) cursor = h.kind === 'box' ? cursorFor(h.handle) : 'grab';
      else if (hitAnnotation(d.annotations, p, unit, measure) >= 0) cursor = 'move';
    }
    canvas.style.cursor = cursor;
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const d = docRef.current;
    const drag = dragRef.current;
    if (!d) return;
    const p = toImage(e);
    if (!drag) return updateCursor(e.currentTarget, p, e.pointerType === 'touch');
    switch (drag.kind) {
      case 'draw': {
        const cur = draftRef.current;
        if (!cur) break;
        if (isFreehand(cur)) {
          const last = cur.points[cur.points.length - 1];
          if (Math.hypot(last.x - p.x, last.y - p.y) >= unit) setDraft({ ...cur, points: [...cur.points, p] });
        } else {
          setDraft({ ...cur, points: [cur.points[0], e.shiftKey ? constrain(cur.points[0], p, cur.tool) : p] });
        }
        break;
      }
      case 'move':
        setLive({ ...d, annotations: d.annotations.map((a, i) => (i === drag.index ? moveAnnotation(drag.orig, p.x - drag.start.x, p.y - drag.start.y) : a)) });
        break;
      case 'handle':
        setLive({ ...d, annotations: d.annotations.map((a, i) => (i === drag.index ? dragHandle(drag.orig, drag.handle, p, e.shiftKey) : a)) });
        break;
      case 'crop-new':
        setCrop(rectFromPoints(drag.start, e.shiftKey ? constrain(drag.start, p, 'crop') : p));
        break;
      case 'crop-move': {
        const x = Math.min(Math.max(0, drag.orig.x + p.x - drag.start.x), d.width - drag.orig.w);
        const y = Math.min(Math.max(0, drag.orig.y + p.y - drag.start.y), d.height - drag.orig.h);
        setCrop({ ...drag.orig, x, y });
        break;
      }
      case 'crop-resize':
        setCrop(resizeRect(drag.orig, drag.handle, p));
        break;
    }
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const d = docRef.current;
    const drag = dragRef.current;
    dragRef.current = null;
    if (!d || !drag) return;
    switch (drag.kind) {
      case 'draw': {
        const done = draftRef.current;
        if (done && isValid(done)) {
          commit({ ...d, annotations: [...d.annotations, done] });
          // A new annotation is selected at once, ready to move or resize.
          setSelected(d.annotations.length);
        }
        setDraft(null);
        break;
      }
      case 'move':
      case 'handle': {
        const now = d.annotations[drag.index];
        if (now && JSON.stringify(now.points) !== JSON.stringify(drag.orig.points)) pushSnapshot(drag.snapshot);
        break;
      }
      case 'crop-new':
      case 'crop-resize': {
        const box = cropRef.current;
        if (box && (box.w < 4 * unit || box.h < 4 * unit)) setCrop(null);
        break;
      }
      case 'crop-move':
        break;
    }
    updateCursor(e.currentTarget, toImage(e), e.pointerType === 'touch');
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const d = docRef.current;
    if (!d || tool === 'crop') return;
    const i = hitAnnotation(d.annotations, toImage(e), unit, measure);
    if (i >= 0 && d.annotations[i].tool === 'text') editText(i);
  };

  // ---- keyboard

  const onKey = (e: KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (!docRef.current || saving) return;
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();
    if (mod && key === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if (mod && key === 'y') {
      e.preventDefault();
      redo();
      return;
    }
    if (mod || e.altKey) return;
    if (e.key === 'Escape') {
      if (crop) setCrop(null);
      else if (selected !== null) setSelected(null);
      else return;
      e.preventDefault();
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (selected === null) return;
      e.preventDefault();
      deleteSelected();
      return;
    }
    if (e.key === 'Enter' && tool === 'crop' && crop && target?.tagName !== 'BUTTON') {
      e.preventDefault();
      applyCrop();
      return;
    }
    const arrows: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    if (arrows[e.key] && selected !== null) {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      nudge(arrows[e.key][0] * step, arrows[e.key][1] * step);
      return;
    }
    const next = (Object.keys(TOOL_KEYS) as EditorTool[]).find((k) => TOOL_KEYS[k] === key);
    if (next && !e.shiftKey) {
      e.preventDefault();
      setTool(next);
    }
  };
  useEdgeFade(rootRef, '.v2-image-editor__bar, .v2-image-editor__options', isOpen);

  const keyRef = useRef(onKey);
  keyRef.current = onKey;

  useEffect(() => {
    if (!isOpen) return;
    const listener = (e: KeyboardEvent) => keyRef.current(e);
    window.addEventListener('keydown', listener, true);
    return () => window.removeEventListener('keydown', listener, true);
  }, [isOpen]);

  // ---- save

  const handleSave = async () => {
    commitText();
    const d = docRef.current;
    if (!d) return;
    setSaving(true);
    try {
      const box = cropRef.current;
      const area = tool === 'crop' && box && box.w >= 1 && box.h >= 1 ? roundRect(box, d) : { x: 0, y: 0, w: d.width, h: d.height };
      const out = makeCanvas(area.w, area.h);
      const ctx = out.getContext('2d');
      if (!ctx) throw new Error('Could not get canvas context');
      // JPEG has no transparency; paint transparent areas white rather than black.
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, area.w, area.h);
      ctx.translate(-area.x, -area.y);
      ctx.drawImage(d.base, 0, 0);
      drawAnnotations(ctx, d.annotations, { mosaic, fontFamily });
      await onSave(out.toDataURL('image/jpeg', 0.95));
      onClose();
    } catch (err) {
      console.error('Error saving image:', err);
    } finally {
      setSaving(false);
    }
  };

  // ---- view

  const mac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
  const toolLabel = (k: EditorTool) => t(`v2.imageEditor.tools.${k}`);
  const withKey = (k: EditorTool) => `${toolLabel(k)} (${TOOL_KEYS[k].toUpperCase()})`;
  const dirty = past.length > 0;
  const shownStyle: AnnotationStyle = textEdit
    ? { ...style, color: textEdit.color, level: textEdit.level }
    : selectedAnnotation
      ? { color: selectedAnnotation.color, level: selectedAnnotation.level, filled: selectedAnnotation.filled, mosaicBrush: selectedAnnotation.mosaicBrush }
      : style;
  const styleTool: AnnotationTool | null = textEdit ? 'text' : selectedAnnotation ? selectedAnnotation.tool : tool !== 'select' && tool !== 'crop' ? tool : null;
  const isMosaicBox = styleTool === 'mosaic' && (selectedAnnotation ? !selectedAnnotation.mosaicBrush : !style.mosaicBrush);
  const sizeLabel = styleTool === 'text' ? t('v2.imageEditor.fontSize') : styleTool === 'step' ? t('v2.imageEditor.badgeSize') : t('v2.imageEditor.strokeWidth');
  const cropPixels = crop && doc ? roundRect(crop, doc) : null;

  const textMeasure = textEdit ? measure(textEdit.value || t('v2.imageEditor.textPlaceholder'), fontSize(textEdit)) : null;

  let options: React.ReactNode;
  if (tool === 'crop') {
    options = cropPixels ? (
      <>
        <Text as="span" variant="label-medium" className="v2-image-editor__readout">
          {cropPixels.w} × {cropPixels.h} px
        </Text>
        <span className="v2-image-editor__divider" />
        <Button variant="text" size="xs" icon="close" onClick={() => setCrop(null)}>
          {t('projectViewer.common.cancel', { defaultValue: 'Cancel' })}
        </Button>
        <Button variant="tonal" size="xs" icon="check" onClick={applyCrop}>
          {t('v2.imageEditor.applyCrop', { defaultValue: 'Apply' })}
        </Button>
      </>
    ) : (
      <Text as="span" variant="body-small" className="v2-image-editor__hint">
        {t('v2.imageEditor.cropHint')}
      </Text>
    );
  } else if (styleTool) {
    options = (
      <>
        {styleTool !== 'mosaic' && (
          <>
            <span className="v2-image-editor__swatches" role="radiogroup" aria-label={t('v2.imageEditor.color')}>
              {PALETTE.map((c) => (
                <button
                  key={c}
                  type="button"
                  role="radio"
                  aria-checked={shownStyle.color === c}
                  className="v2-color-swatch m3-focus-ring"
                  data-selected={shownStyle.color === c ? '' : undefined}
                  style={{ backgroundColor: c }}
                  aria-label={c}
                  onClick={() => applyStyle({ color: c })}
                />
              ))}
            </span>
            <span className="v2-image-editor__divider" />
          </>
        )}
        {!isMosaicBox && (
          <span className="v2-image-editor__sizes" role="radiogroup" aria-label={sizeLabel}>
            {SIZE_DOTS.map((dot, i) => (
              <button
                key={dot}
                type="button"
                role="radio"
                aria-checked={shownStyle.level === i}
                aria-label={`${sizeLabel} ${i + 1}`}
                title={`${sizeLabel} ${i + 1}`}
                className="v2-image-editor__size m3-focus-ring"
                data-selected={shownStyle.level === i ? '' : undefined}
                onClick={() => applyStyle({ level: i as SizeLevel })}
              >
                <span style={{ width: dot, height: dot }} />
              </button>
            ))}
          </span>
        )}
        {(styleTool === 'rect' || styleTool === 'ellipse') && (
          <>
            <span className="v2-image-editor__divider" />
            <IconButton icon="format_color_fill" size="sm" selected={shownStyle.filled} label={t('v2.imageEditor.filled')} tooltip onClick={() => applyStyle({ filled: !shownStyle.filled })} />
          </>
        )}
        {styleTool === 'mosaic' && (
          <>
            {!isMosaicBox && <span className="v2-image-editor__divider" />}
            <IconButton
              icon="crop_square"
              size="sm"
              selected={!shownStyle.mosaicBrush}
              label={t('v2.imageEditor.mosaicBox')}
              tooltip
              disabled={!!selectedAnnotation}
              onClick={() => applyStyle({ mosaicBrush: false })}
            />
            <IconButton
              icon="brush"
              size="sm"
              selected={shownStyle.mosaicBrush}
              label={t('v2.imageEditor.mosaicBrush')}
              tooltip
              disabled={!!selectedAnnotation}
              onClick={() => applyStyle({ mosaicBrush: true })}
            />
          </>
        )}
        {selectedAnnotation && !textEdit && (
          <>
            <span className="v2-image-editor__divider" />
            <IconButton icon="delete" size="sm" className="v2-icon-danger" label={t('v2.imageEditor.deleteAnnotation')} tooltip onClick={deleteSelected} />
          </>
        )}
      </>
    );
  } else {
    options = (
      <Text as="span" variant="body-small" className="v2-image-editor__hint">
        {t('v2.imageEditor.selectHint')}
      </Text>
    );
  }

  return (
    <Dialog
      open={isOpen}
      onClose={onClose}
      dismissible={!dirty && !saving}
      describeContent={false}
      fullScreen="compact"
      maxWidth={1100}
      headline={t('projectViewer.imageEditor.title', { defaultValue: 'Edit Image' })}
      actions={
        <>
          <Button variant="text" icon="restart_alt" className="me-auto" disabled={!dirty || saving} onClick={resetOriginal}>
            {t('v2.imageEditor.resetOriginal', { defaultValue: 'Reset Original' })}
          </Button>
          <Button variant="text" onClick={onClose}>
            {t('projectViewer.common.cancel', { defaultValue: 'Cancel' })}
          </Button>
          <Button variant="filled" icon="check" loading={saving} disabled={!doc} onClick={() => void handleSave()}>
            {saving ? t('v2.feedback.saving', { defaultValue: 'Saving...' }) : t('projectViewer.common.save', { defaultValue: 'Save' })}
          </Button>
        </>
      }
    >
      <div ref={rootRef} className="v2-image-editor">
        <Toolbar type="floating" flat className="v2-image-editor__bar" aria-label={t('v2.imageEditor.toolbar')}>
          <span className="v2-image-editor__group">
            {(['select', 'crop'] as EditorTool[]).map((k) => (
              <IconButton key={k} icon={TOOL_ICONS[k]} size="sm" selected={tool === k} label={withKey(k)} tooltip disabled={!doc} onClick={() => setTool(k)} />
            ))}
          </span>
          <span className="v2-image-editor__divider" />
          <span className="v2-image-editor__group">
            {ANNOTATION_TOOLS.map((k) => (
              <IconButton key={k} icon={TOOL_ICONS[k]} size="sm" selected={tool === k} label={withKey(k)} tooltip disabled={!doc} onClick={() => setTool(k)} />
            ))}
          </span>
          <span className="v2-image-editor__divider" />
          <span className="v2-image-editor__group">
            <IconButton icon="undo" size="sm" label={`${t('v2.imageEditor.undo')} (${mac ? '⌘Z' : 'Ctrl+Z'})`} tooltip disabled={!textEdit && past.length === 0} onClick={undo} />
            <IconButton icon="redo" size="sm" label={`${t('v2.imageEditor.redo')} (${mac ? '⇧⌘Z' : 'Ctrl+Y'})`} tooltip disabled={future.length === 0 || !!textEdit} onClick={redo} />
            <IconButton icon="ink_eraser" size="sm" label={t('v2.imageEditor.clearAnnotations')} tooltip disabled={!doc || doc.annotations.length === 0} onClick={clearAnnotations} />
          </span>
        </Toolbar>
        {/* Keep focus in the text field while its colour or size is picked. */}
        <div className="v2-image-editor__options" onMouseDown={(e) => textEdit && e.preventDefault()}>
          {options}
        </div>
        <div className="v2-image-editor__canvas">
          {loadError ? (
            <div className="v2-notice" data-tone="error" role="alert">
              <Icon name="broken_image" />
              <Text variant="body-medium">{t('v2.imageEditor.loadFailed')}</Text>
            </div>
          ) : !doc ? (
            <LoadingIndicator />
          ) : (
            <div className="v2-image-editor__stage">
              <canvas
                ref={canvasRef}
                width={doc.width}
                height={doc.height}
                role="img"
                aria-label={t('v2.accessibility.imageEditor')}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
                onDoubleClick={onDoubleClick}
                // The canvas takes no focus, so a press on it must not pull focus from the text field.
                onMouseDown={(e) => e.preventDefault()}
              />
              {textEdit && textMeasure && (
                <input
                  ref={textInputRef}
                  className="v2-image-editor__text"
                  value={textEdit.value}
                  placeholder={t('v2.imageEditor.textPlaceholder')}
                  aria-label={toolLabel('text')}
                  spellCheck={false}
                  style={{
                    left: textEdit.origin.x / unit - 3,
                    top: textEdit.origin.y / unit - 2,
                    width: textMeasure.width / unit + 16,
                    font: textFont(fontSize(textEdit) / unit, fontFamily),
                    color: textEdit.color,
                  }}
                  onChange={(e) => setTextEdit({ ...textEdit, value: e.target.value })}
                  onBlur={commitText}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      commitText();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      cancelText();
                    }
                  }}
                />
              )}
            </div>
          )}
        </div>
      </div>
    </Dialog>
  );
}
