import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { brandColors, brandIconSvg, DEFAULT_BRAND_COLORS } from '../../../src/v2/theme/brandIcon';
import { DEFAULT_SEED } from '../../../src/v2/theme/prefs';

describe('brand icon', () => {
  test('the default seed gives the colors of the static favicon', () => {
    expect(brandColors(DEFAULT_SEED)).toEqual(DEFAULT_BRAND_COLORS);
    const svg = readFileSync(new URL('../../../public/favicon.svg', import.meta.url), 'utf8');
    expect(svg.replace(/\s+/g, '')).toBe(brandIconSvg(DEFAULT_BRAND_COLORS).replace(/\s+/g, ''));
  });

  test('the colors follow the seed', () => {
    const red = brandColors('#E53935');
    expect(red).not.toEqual(DEFAULT_BRAND_COLORS);
    expect(brandIconSvg(red)).toContain(red.from);
  });

  test('a monochrome scheme keeps the mark gray', () => {
    const { from } = brandColors('#4F46E5', 'monochrome');
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(from.slice(i, i + 2), 16));
    expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThan(12);
  });
});
