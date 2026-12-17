import { z } from 'zod';

/** Tags one post keeps; matches the most DeviantArt takes on a deviation. */
export const POST_TAGS_MAX = 30;
/** Longest tag kept; matches the longest Threads topic. */
export const POST_TAG_MAX_LENGTH = 50;

/**
 * A post's tags as stored: trimmed, without a leading "#", inner whitespace
 * collapsed, cut to 50 characters, without duplicates (case ignored, first
 * spelling kept), at most 30.
 */
export function normalizePostTags(values: readonly string[]): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const tag = Array.from(value.replace(/^[\s#＃]+/u, '').replace(/\s+/g, ' ').trim())
      .slice(0, POST_TAG_MAX_LENGTH)
      .join('')
      .trim();
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length === POST_TAGS_MAX) break;
  }
  return tags;
}

/**
 * Request field for a post's tags; pass the value through normalizePostTags
 * before storing it. (No zod transform: MCP tool schemas must map to JSON Schema.)
 */
export const postTagsInput = z.array(z.string().max(200)).max(100);
