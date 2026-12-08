import { useMemo } from 'react';
import { useOptionalTheme } from '../../m3';
import { brandColors, brandIconSvg, DEFAULT_BRAND_COLORS, svgDataUrl } from '../theme/brandIcon';

/** The Remix Studio mark in the colors of the current theme, as the favicon shows it. */
export function BrandMark({ size = 40, className }: { size?: number; className?: string }) {
  const theme = useOptionalTheme();
  const seed = theme?.seed;
  const variant = theme?.variant;
  const src = useMemo(() => {
    let colors = DEFAULT_BRAND_COLORS;
    try {
      if (seed) colors = brandColors(seed, variant);
    } catch {
      // An unusable seed keeps the default mark.
    }
    return svgDataUrl(brandIconSvg(colors));
  }, [seed, variant]);
  return <img src={src} alt="Remix Studio" width={size} height={size} className={className} />;
}
