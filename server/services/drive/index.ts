import type { Readable } from 'node:stream';
import { GoogleDriveProvider } from './google-drive';
import { OneDriveProvider } from './onedrive';

/** Providers a finished export can be released to, and a project bundle imported from. */
export const DRIVE_PROVIDERS = ['google-drive', 'onedrive'] as const;
export type DriveProviderId = (typeof DRIVE_PROVIDERS)[number];

export function isDriveProviderId(value: string): value is DriveProviderId {
  return (DRIVE_PROVIDERS as readonly string[]).includes(value);
}

export interface DriveTokenSet {
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: Date;
  scopes?: string[];
}

export interface DriveProfile {
  accountId: string;
  displayName?: string;
  email?: string;
  avatarUrl?: string;
}

export interface DriveConnectResult {
  tokens: DriveTokenSet;
  profile: DriveProfile;
}

/** Decrypted secrets of a stored connection, handed to a provider at upload time. */
export interface DriveSession {
  accessToken?: string;
  refreshToken?: string;
  folderId?: string | null;
}

export interface DriveUploadInput {
  fileName: string;
  totalBytes: number;
  /** Opens the archive stream. Called once, and the provider consumes it fully. */
  openStream: () => Promise<Readable>;
  onProgress: (bytesTransferred: number) => Promise<void> | void;
  /**
   * Called when a provider rotates its stored secrets mid-upload (Microsoft
   * hands out a fresh refresh token on every exchange), so the connection can
   * be updated instead of going stale after one upload.
   */
  onTokenRefresh?: DriveTokenRefreshHandler;
}

export interface DriveUploadResult {
  fileId: string;
  url: string | null;
}

/** Persists the secrets a provider hands back when it rotates them. */
export type DriveTokenRefreshHandler = (tokens: DriveTokenSet) => Promise<void> | void;

/** A folder to open, or a zip archive that can be imported. */
export interface DriveEntry {
  id: string;
  name: string;
  kind: 'folder' | 'file';
  size?: number;
  /** ISO timestamp. */
  modifiedAt?: string;
}

export interface DriveListInput {
  /** A folder from an earlier listing; the drive's top level when omitted. */
  folderId?: string;
  /** `nextCursor` of the previous page. */
  cursor?: string;
  onTokenRefresh?: DriveTokenRefreshHandler;
}

export interface DriveListResult {
  entries: DriveEntry[];
  nextCursor: string | null;
}

/** One file, opened for reading. The token or signed link behind it expires, so open it again rather than keep it. */
export interface DriveFileHandle {
  id: string;
  name: string;
  size: number;
  /** Request the bytes from `start` on. Aborting the signal drops the transfer. */
  read(start: number, signal?: AbortSignal): Promise<Response>;
}

/** Thrown when a file or folder is gone, or this connection may not see it. */
export class DriveNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriveNotFoundError';
  }
}

/**
 * Thrown when a connection's stored authorization no longer works. The caller
 * marks the connection expired so the UI can prompt for a reconnect instead of
 * silently retrying a dead token.
 */
export class DriveAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DriveAuthError';
  }
}

export interface IDriveProvider {
  readonly provider: DriveProviderId;
  readonly label: string;
  /** False when the server is missing the env vars this provider needs. */
  isConfigured(): boolean;

  getAuthUrl(state: string): string;
  exchangeCode(code: string): Promise<DriveConnectResult>;

  upload(session: DriveSession, input: DriveUploadInput): Promise<DriveUploadResult>;

  /** Zip archives, plus the folders that may hold more where the provider lets the app see them. */
  list(session: DriveSession, input: DriveListInput): Promise<DriveListResult>;
  openFile(
    session: DriveSession,
    fileId: string,
    onTokenRefresh?: DriveTokenRefreshHandler,
  ): Promise<DriveFileHandle>;
}

/** Ids from the client go into request paths, so only the characters the providers use are let through. */
export function isDriveItemId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9!_-]{1,256}$/.test(value);
}

/** Turn a failed provider response into an error worth showing. */
export async function driveResponseError(res: Response, label: string, action: string): Promise<Error> {
  const detail = (await res.text().catch(() => '')).slice(0, 500);
  console.error(`[${label}] ${action} failed: ${res.status} ${detail}`);
  if (res.status === 401) {
    return new DriveAuthError(`${label} authorization expired. Please reconnect it on the Releases page.`);
  }
  if (res.status === 404) {
    return new DriveNotFoundError(`${label} could not find that item. It may have been moved or deleted.`);
  }
  return new Error(`${label} ${action} failed (${res.status})`);
}

const registry: Record<DriveProviderId, () => IDriveProvider> = {
  'google-drive': () => new GoogleDriveProvider(),
  onedrive: () => new OneDriveProvider(),
};

export class DriveFactory {
  static getProvider(provider: string): IDriveProvider {
    if (!isDriveProviderId(provider)) {
      throw new Error(`Unsupported drive provider: ${provider}`);
    }
    return registry[provider]();
  }

  /** Every provider, whether or not this server has it configured. */
  static list(): IDriveProvider[] {
    return DRIVE_PROVIDERS.map((id) => registry[id]());
  }
}
