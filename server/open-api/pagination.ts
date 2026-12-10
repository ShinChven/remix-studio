/**
 * Cursor pagination for the external API. Lists are ordered by creation time
 * and then id, so the order is total and stable while records are added. The
 * cursor names the last record of a page; the next page starts after it.
 */

export interface PageCursor {
  createdAt: Date;
  id: string;
}

export function encodeCursor(row: { createdAt: Date; id: string }): string {
  return Buffer.from(JSON.stringify([row.createdAt.toISOString(), row.id])).toString('base64url');
}

/** The cursor a client sent back, or null when it is not one this API made. */
export function decodeCursor(value: string): PageCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [createdAt, id] = parsed;
    if (typeof createdAt !== 'string' || typeof id !== 'string' || !id || id.length > 128) return null;
    const date = new Date(createdAt);
    if (Number.isNaN(date.getTime())) return null;
    return { createdAt: date, id };
  } catch {
    return null;
  }
}

/** Records after the cursor in the given order; no condition for the first page. */
export function pageWhere(cursor: PageCursor | null, order: 'asc' | 'desc') {
  if (!cursor) return {};
  const beyond = order === 'desc' ? 'lt' : 'gt';
  return {
    OR: [
      { createdAt: { [beyond]: cursor.createdAt } },
      { createdAt: cursor.createdAt, id: { [beyond]: cursor.id } },
    ],
  };
}
