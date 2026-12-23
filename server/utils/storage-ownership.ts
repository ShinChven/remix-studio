import type { Prisma, PrismaClient } from '@prisma/client';
import type { Job, LibraryItem, LibraryType, WorkflowItem } from '../../src/types';
import { stripToKey } from './storage-keys';

/** A request named a stored file that is not in the account. */
export class ForeignFileError extends Error {
  readonly status = 403;
  readonly code = 'foreign_file';

  constructor(message = 'This refers to a file that is not stored in this account.') {
    super(message);
    this.name = 'ForeignFileError';
  }
}

/** Whether a storage key is inside a folder, given without its trailing slash. */
export function isInStorageFolder(folder: string, key: string): boolean {
  return key.startsWith(`${folder}/`) && !key.split('/').includes('..');
}

/**
 * Whether a storage key is in one of the account's own folders: libraries,
 * projects and uploads share one, Ultra HDR gain maps have another.
 */
export function isOwnStorageKey(userId: string, key: string): boolean {
  if (!userId) return false;
  return isInStorageFolder(userId, key) || isInStorageFolder(`hdr-gainmaps/${userId}`, key);
}

/** The storage key a value names, or null for a data URL, a link to another site, or nothing. */
function namedStorageKey(value: unknown, bucket: string): string | null {
  if (typeof value !== 'string' || !value || value.startsWith('data:')) return null;
  // A signed link to the bucket names the key it points at. Readers may unwrap
  // a link more than once, so it is followed to the end.
  let key = value;
  for (;;) {
    const inner = stripToKey(key, bucket) ?? '';
    if (inner === key) break;
    key = inner;
  }
  return !key || /^https?:\/\//.test(key) ? null : key;
}

/** Whether a workflow step or library of this type holds files rather than text. */
export const isMediaType = (type: unknown) => type === 'image' || type === 'video' || type === 'audio';

/** The values of a library item that name files. A text library's content is the text itself. */
export function libraryItemFiles(
  libraryType: LibraryType | string,
  item: Partial<Record<keyof Pick<LibraryItem, 'content' | 'thumbnailUrl' | 'optimizedUrl'>, string | null>>,
): unknown[] {
  return [libraryType === 'text' ? undefined : item.content, item.thumbnailUrl, item.optimizedUrl];
}

/** The values of a workflow that name files. */
export function workflowFiles(
  workflow: ReadonlyArray<{ type: string; value?: string | null; thumbnailUrl?: string | null; optimizedUrl?: string | null }>,
): unknown[] {
  return workflow.flatMap((item) => [isMediaType(item.type) ? item.value : undefined, item.thumbnailUrl, item.optimizedUrl]);
}

type JobFiles = Partial<Pick<Job, 'imageUrl' | 'thumbnailUrl' | 'optimizedUrl'>> & {
  imageContexts?: unknown;
  videoContexts?: unknown;
  audioContexts?: unknown;
  workflowSnapshot?: unknown;
  comfyInputs?: unknown;
};

const list = <T,>(value: unknown): T[] => (Array.isArray(value) ? value.filter(Boolean) : []);

/** The values of a job that name files: its references, its results, and those in its saved workflow. */
export function jobFiles(job: JobFiles): unknown[] {
  return [
    job.imageUrl,
    job.thumbnailUrl,
    job.optimizedUrl,
    ...list(job.imageContexts),
    ...list(job.videoContexts),
    ...list(job.audioContexts),
    ...workflowFiles(list<WorkflowItem>(job.workflowSnapshot)),
    ...list<{ kind?: string; value?: unknown }>(job.comfyInputs).map((input) => (input.kind === 'text' ? undefined : input.value)),
  ];
}

export interface StorageOwnership {
  /**
   * The values that name a stored file outside the account. Anyone who can save
   * such a value gets links to the file and can delete it, so it must be refused
   * before a record is written.
   */
  foreign(userId: string, values: readonly unknown[], db?: Prisma.TransactionClient): Promise<string[]>;
}

/** Refuses values that name a stored file outside the account. */
export async function assertOwnFiles(
  repository: { foreignFiles(userId: string, values: readonly unknown[]): Promise<string[]> },
  userId: string,
  values: readonly unknown[],
): Promise<void> {
  if ((await repository.foreignFiles(userId, values)).length > 0) throw new ForeignFileError();
}

/** For data the operator loads from the server's own disk. */
export const TRUSTED_STORAGE: StorageOwnership = { foreign: async () => [] };

export class AccountStorageOwnership implements StorageOwnership {
  constructor(private readonly prisma: PrismaClient, private readonly bucket: string) {}

  async foreign(userId: string, values: readonly unknown[], db: Prisma.TransactionClient = this.prisma): Promise<string[]> {
    const outside = new Map<string, string>();
    for (const value of values) {
      const key = namedStorageKey(value, this.bucket);
      if (key && !isOwnStorageKey(userId, key)) outside.set(value as string, key);
    }
    if (outside.size === 0) return [];

    // Post media is kept by campaign rather than under the account's folder.
    const campaignOf = (key: string) => /^campaigns\/([^/]+)\//.exec(key)?.[1];
    const campaignIds = [...new Set([...outside.values()].map(campaignOf).filter((id): id is string => Boolean(id)))];
    const campaigns = campaignIds.length > 0
      ? await db.campaign.findMany({ where: { userId, id: { in: campaignIds } }, select: { id: true } })
      : [];
    return [...outside]
      .filter(([, key]) => !campaigns.some(({ id }) => isInStorageFolder(`campaigns/${id}`, key)))
      .map(([value]) => value);
  }
}
