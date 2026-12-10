import { describe, expect, it } from 'vitest';
import {
  type Annotation,
  annotationHandles,
  bounds,
  constrain,
  dragHandle,
  hitAnnotation,
  hitTest,
  isLightColor,
  isValid,
  lineWidth,
  resizeRect,
  restyle,
  stepNumbers,
} from '../../../src/v2/lib/imageAnnotations';

const measure = (text: string, size: number) => ({ width: text.length * size * 0.5, height: size });

function make(partial: Partial<Annotation>): Annotation {
  return { tool: 'rect', color: '#FA3B36', level: 1, unit: 1, filled: false, mosaicBrush: false, points: [], text: '', ...partial };
}

describe('image annotations', () => {
  it('scales widths by the unit the annotation was made at', () => {
    expect(lineWidth(make({ tool: 'pen', level: 1, unit: 2 }))).toBe(8);
    expect(lineWidth(make({ tool: 'step', level: 2, unit: 1 }))).toBe(18);
  });

  it('hits an outlined rectangle on its edge only, and a filled one inside', () => {
    const rect = make({ points: [{ x: 0, y: 0 }, { x: 100, y: 100 }] });
    expect(hitTest(rect, { x: 100, y: 50 }, 1, measure)).toBe(true);
    expect(hitTest(rect, { x: 50, y: 50 }, 1, measure)).toBe(false);
    expect(hitTest({ ...rect, filled: true }, { x: 50, y: 50 }, 1, measure)).toBe(true);
  });

  it('hits lines near the segment and picks the topmost annotation', () => {
    const line = make({ tool: 'line', points: [{ x: 0, y: 0 }, { x: 100, y: 0 }] });
    const box = make({ tool: 'rect', filled: true, points: [{ x: 40, y: -10 }, { x: 60, y: 10 }] });
    expect(hitTest(line, { x: 50, y: 4 }, 1, measure)).toBe(true);
    expect(hitTest(line, { x: 50, y: 20 }, 1, measure)).toBe(false);
    expect(hitAnnotation([line, box], { x: 50, y: 0 }, 1, measure)).toBe(1);
    expect(hitAnnotation([line, box], { x: 10, y: 0 }, 1, measure)).toBe(0);
    expect(hitAnnotation([line, box], { x: 10, y: 50 }, 1, measure)).toBe(-1);
  });

  it('measures text bounds from its origin', () => {
    const text = make({ tool: 'text', text: 'abcd', points: [{ x: 10, y: 20 }] });
    expect(bounds(text, measure)).toEqual({ x: 10, y: 20, w: 44, h: 22 });
  });

  it('rejects empty shapes and text', () => {
    expect(isValid(make({ points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }))).toBe(false);
    expect(isValid(make({ points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] }))).toBe(true);
    expect(isValid(make({ tool: 'text', text: '  ', points: [{ x: 0, y: 0 }] }))).toBe(false);
  });

  it('constrains boxes to squares and lines to 45° steps', () => {
    expect(constrain({ x: 0, y: 0 }, { x: 10, y: -4 }, 'rect')).toEqual({ x: 10, y: -10 });
    const end = constrain({ x: 0, y: 0 }, { x: 10, y: 1 }, 'line');
    expect(end.x).toBeCloseTo(Math.hypot(10, 1));
    expect(end.y).toBeCloseTo(0);
  });

  it('resizes a box by a handle, flipping when dragged past the opposite edge', () => {
    expect(resizeRect({ x: 0, y: 0, w: 10, h: 10 }, 'br', { x: 20, y: 30 })).toEqual({ x: 0, y: 0, w: 20, h: 30 });
    expect(resizeRect({ x: 10, y: 10, w: 10, h: 10 }, 'l', { x: 30, y: 0 })).toEqual({ x: 20, y: 10, w: 10, h: 10 });
  });

  it('gives boxes eight handles and lines two endpoints', () => {
    expect(annotationHandles(make({ points: [{ x: 0, y: 0 }, { x: 4, y: 4 }] }))).toHaveLength(8);
    expect(annotationHandles(make({ tool: 'arrow', points: [{ x: 0, y: 0 }, { x: 4, y: 4 }] }))).toHaveLength(2);
    expect(annotationHandles(make({ tool: 'pen', points: [{ x: 0, y: 0 }, { x: 4, y: 4 }] }))).toHaveLength(0);
    expect(annotationHandles(make({ tool: 'mosaic', mosaicBrush: true, points: [{ x: 0, y: 0 }, { x: 4, y: 4 }] }))).toHaveLength(0);
  });

  it('drags a line endpoint while keeping the other end', () => {
    const line = make({ tool: 'line', points: [{ x: 0, y: 0 }, { x: 10, y: 0 }] });
    expect(dragHandle(line, { kind: 'endpoint', first: false }, { x: 5, y: 7 }, false).points).toEqual([
      { x: 0, y: 0 },
      { x: 5, y: 7 },
    ]);
  });

  it('numbers steps in order, skipping other annotations', () => {
    const step = make({ tool: 'step', points: [{ x: 0, y: 0 }] });
    expect(stepNumbers([step, make({}), step, step])).toEqual([1, 0, 2, 3]);
  });

  it('keeps a mosaic box its colour and size when restyled', () => {
    const mosaic = make({ tool: 'mosaic', level: 0, color: '#FA3B36' });
    expect(restyle(mosaic, { color: '#007AFF', level: 2, filled: false, mosaicBrush: false })).toMatchObject({ color: '#FA3B36', level: 0 });
    expect(restyle(make({}), { color: '#007AFF', level: 2, filled: true, mosaicBrush: false })).toMatchObject({ color: '#007AFF', level: 2, filled: true });
  });

  it('reads white and yellow as light colours', () => {
    expect(isLightColor('#FFFFFF')).toBe(true);
    expect(isLightColor('#FFD400')).toBe(true);
    expect(isLightColor('#007AFF')).toBe(false);
    expect(isLightColor('#FA3B36')).toBe(false);
  });
});
