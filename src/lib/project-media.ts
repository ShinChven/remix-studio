import type { CivitaiGenerationConfig, ProjectType } from '../types';

export type ProjectMediaType = 'image' | 'video' | 'text' | 'audio';

/**
 * The kind of media a project's album holds. ComfyUI and Civitai projects
 * make images or videos: ComfyUI's output format decides, and a Civitai
 * project's media type.
 */
export function projectMediaType(project: {
  type?: ProjectType | string | null;
  format?: string | null;
  civitaiConfig?: Pick<CivitaiGenerationConfig, 'mediaType'> | null;
}): ProjectMediaType {
  if (project.type === 'comfyui') return project.format === 'mp4' ? 'video' : 'image';
  if (project.type === 'civitai') return project.civitaiConfig?.mediaType === 'video' ? 'video' : 'image';
  if (project.type === 'video' || project.type === 'text' || project.type === 'audio') return project.type;
  return 'image';
}

/** Project types whose albums hold images or videos, which posts and campaigns take. */
export const VISUAL_PROJECT_TYPES = ['image', 'video', 'comfyui', 'civitai'] as const;

const WATERMARKABLE_IMAGE_FORMATS = new Set(['jpeg', 'jpg', 'png', 'webp', 'gif', 'avif', 'heic', 'heif']);
const WATERMARKABLE_IMAGE_EXT = /\.(jpe?g|png|webp|gif|avif|heic|heif)$/i;

/**
 * Whether an album item is a still/raster image eligible for watermarking.
 * Always classifies from the original item's `format` and `imageUrl`, never
 * from an optimized variant key (videos store a `.opt.jpg` poster there).
 */
export function isWatermarkableAlbumItem(item: { format?: string | null; imageUrl?: string | null }): boolean {
  const format = typeof item.format === 'string' ? item.format.trim().toLowerCase() : '';
  if (format) return WATERMARKABLE_IMAGE_FORMATS.has(format);
  const path = (item.imageUrl || '').split('?')[0];
  return WATERMARKABLE_IMAGE_EXT.test(path);
}
