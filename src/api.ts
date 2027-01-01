import { LIVE_CLIENT_HEADER, LIVE_CLIENT_ID } from './lib/live';
import type { RunnerLoraProblem } from './lib/runnerLoras';
import { isHdrDisplaySupported } from './lib/ultra-hdr-compositor';
import { AlbumItem, AppData, AutoTagRunStatus, AutoTagScope, AutoTagSettings, CivitaiResource, CivitaiSearchResult, InviteCode, Library, LibraryItem, PasskeySummary, Project, ProjectImportTask, Provider, ProviderModelSettings, ProviderType, SecuritySettings, User, UserDetail, UserRole, UserStatus, UserSummary, TrashItem, TrashedProject, ExportTask, StorageAnalysis, PaginatedResult, PromptLimitMeta, CustomModelAlias, QueueMonitorJobPage, QueueMonitorStatus, QueueMonitorView, RunnerJobStatus, RunnerOverview, RunnerServerSettings } from './types';

function getHeaders(isJson = true): HeadersInit {
  const headers: Record<string, string> = {};
  if (isJson) headers['Content-Type'] = 'application/json';
  return headers;
}

// ─── Token Refresh Interceptor ───────────────────────────────────────────────
// Prevents "refresh storm": all concurrent 401s share a single refresh attempt.
// This only dedupes within one tab — the cookie jar is shared across tabs, so
// two tabs whose access token expires at the same moment still race, and the
// loser gets a 409 from /api/auth/refresh.
let refreshPromise: Promise<RefreshOutcome> | null = null;

// 'rotated'    — this tab refreshed the session itself.
// 'concurrent' — another tab won the race (409) and its response carries the
//                fresh cookies; the session is healthy either way.
// 'failed'     — the session is genuinely gone.
type RefreshOutcome = 'rotated' | 'concurrent' | 'failed';

// Time given to a concurrent refresh's Set-Cookie to reach the browser before
// we retry the original request with it.
const CONCURRENT_REFRESH_SETTLE_MS = 300;

async function attemptRefresh(): Promise<RefreshOutcome> {
  if (refreshPromise) return refreshPromise;
  refreshPromise = fetch('/api/auth/refresh', { method: 'POST', credentials: 'include' })
    .then<RefreshOutcome>(async (res) => {
      if (res.ok) return 'rotated';
      // A 409 means another tab already rotated the session and installed fresh
      // cookies in the shared jar, so only the original request needs retrying.
      // Treating it as a failure would sign out a perfectly valid session.
      // Refreshing again here would burn a second rotation, so just give the
      // winner's cookies a moment to land.
      if (res.status === 409) {
        await new Promise((resolve) => setTimeout(resolve, CONCURRENT_REFRESH_SETTLE_MS));
        return 'concurrent';
      }
      return 'failed';
    })
    .catch<RefreshOutcome>(() => 'failed')
    .finally(() => { refreshPromise = null; });
  return refreshPromise;
}

/**
 * Wraps fetch with an automatic silent refresh on 401.
 * If the token has expired, it calls /api/auth/refresh once, then retries.
 * If refresh fails, it redirects to login.
 */
// Pre-login endpoints that must never trigger a refresh (would cause loops).
// Only list paths used BEFORE the user has a session — not management endpoints
// like 2FA setup or passkey registration, which need refresh to stay alive.
const AUTH_FLOW_PREFIXES = [
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/refresh',
  '/api/auth/2fa/verify-login',   // login-time 2FA verification
  '/api/auth/passkeys/login',     // passkey login flow
  '/api/auth/google/',            // OAuth login flow
];

/** Whether the current page is the sign-in page, where a 401 must not redirect again. */
function isOnLoginPage(): boolean {
  return window.location.pathname.startsWith('/login');
}

/** The login page, set to come back to the current page (e.g. a TV link opened from a QR code). */
function loginUrlReturningHere(): string {
  const here = window.location.pathname + window.location.search;
  return here === '/' ? '/login' : `/login?next=${encodeURIComponent(here)}`;
}

async function apiFetch(url: string, init?: RequestInit): Promise<Response> {
  // Tag the request with this tab's live client id, so the change events it
  // causes come back marked as this tab's own.
  const headers = new Headers(init?.headers);
  headers.set(LIVE_CLIENT_HEADER, LIVE_CLIENT_ID);
  const options: RequestInit = { ...init, headers };

  const res = await fetch(url, { ...options, credentials: 'include' });

  if (res.status === 401) {
    // Only skip refresh for core auth flow endpoints, not business endpoints like google-drive
    if (AUTH_FLOW_PREFIXES.some(p => url.startsWith(p))) return res;

    const outcome = await attemptRefresh();
    if (outcome === 'failed') {
      // Refresh failed — redirect to login (but not if already there, to avoid loops)
      if (!isOnLoginPage()) {
        window.location.href = loginUrlReturningHere();
      }
      return res;
    }

    // Retry the original request with fresh token (cookie is now updated)
    const retried = await fetch(url, { ...options, credentials: 'include' });

    // Still 401 after waiting on another tab's rotation: its cookies took longer
    // to land than the settle delay allowed. Refresh on this tab instead of
    // guessing at a longer wait. Only worth a second pass on that path — a 401
    // after our own successful rotation is the endpoint's own answer, not a
    // stale cookie, and must be handed back to the caller untouched.
    if (retried.status === 401 && outcome === 'concurrent') {
      if (await attemptRefresh() !== 'failed') {
        return fetch(url, { ...options, credentials: 'include' });
      }
    }

    return retried;
  }

  return res;
}

async function handleResponse<T>(res: Response, defaultError: string): Promise<T> {
  if (!res.ok) {
    let errorMsg = defaultError;
    try {
      const data = await res.json();
      if (data.error) errorMsg = data.error;
    } catch {
      // Use default error if JSON parsing fails
    }
    throw new Error(errorMsg);
  }
  return res.json();
}

/**
 * The assistant's turn stream. Turns run server-side detached from the request
 * that started them, so every frame carries a sequence number: a client that
 * loses the connection (a reload, a phone sleeping, a flaky network) reattaches
 * with the last number it saw and picks the same turn back up.
 */

/** Raised when the connection drops before the turn reported a result. */
export class AssistantTurnDisconnectedError extends Error {
  readonly disconnected = true;
  constructor(readonly lastSeq: number, message = 'Lost connection to the assistant') {
    super(message);
    this.name = 'AssistantTurnDisconnectedError';
  }
}

/** Raised when the turn itself reported a failure (not a transport problem). */
export class AssistantTurnFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssistantTurnFailedError';
  }
}

/** Raised when a turn is already running in the conversation — attach instead. */
export class AssistantTurnBusyError extends Error {
  readonly busy = true;
  constructor(readonly activeTurn: AssistantActiveTurn | null, message = 'A turn is already running in this conversation') {
    super(message);
    this.name = 'AssistantTurnBusyError';
  }
}

export type AssistantTurnStatusHandler = (event: AssistantStatusEvent, seq: number) => void;

/**
 * Read a turn's NDJSON frames. Resolves with the turn result, or null when the
 * server reports there is no turn to follow (`idle`).
 */
async function handleAssistantTurnStream(
  res: Response,
  onStatusEvent?: AssistantTurnStatusHandler,
  startSeq = 0,
): Promise<AssistantTurnResult | null> {
  if (res.status === 409) {
    const data = await res.json().catch(() => ({} as any));
    throw new AssistantTurnBusyError(data?.activeTurn ?? null, data?.error);
  }
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({} as any));
    throw new Error(errorData.error || 'Request failed');
  }

  const reader = res.body?.getReader();
  if (!reader) throw new Error('No response body');

  const decoder = new TextDecoder();
  let buffer = '';
  let finalResult: AssistantTurnResult | null = null;
  let idle = false;
  let lastSeq = startSeq;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.trim()) continue;
        let data: any;
        try {
          data = JSON.parse(line);
        } catch (e) {
          console.error('Failed to parse NDJSON line', line, e);
          continue;
        }
        if (typeof data.seq === 'number') lastSeq = data.seq;
        if (data.type === 'status') {
          onStatusEvent?.(data.event, lastSeq);
        } else if (data.type === 'result') {
          finalResult = data as AssistantTurnResult;
        } else if (data.type === 'idle') {
          idle = true;
        } else if (data.type === 'error') {
          throw new AssistantTurnFailedError(data.error);
        }
      }
    }
  } catch (e: any) {
    if (e instanceof AssistantTurnFailedError) throw e;
    // Anything else that interrupts the read is the connection, not the turn:
    // the loop is still running server-side and can be picked back up.
    throw new AssistantTurnDisconnectedError(lastSeq, e?.message || 'Lost connection to the assistant');
  }

  if (finalResult) return finalResult;
  if (idle) return null;
  // The body ended without a verdict — same story, the turn outlived the pipe.
  throw new AssistantTurnDisconnectedError(lastSeq);
}

// ========== Auth / Account ==========

export async function fetchCurrentUser(): Promise<User> {
  const res = await apiFetch('/api/auth/me', { headers: getHeaders(false) });
  const data = await handleResponse<{ user: User }>(res, 'Failed to load account');
  return data.user;
}

export async function updatePassword(currentPassword: string, newPassword: string): Promise<void> {
  const res = await apiFetch('/api/auth/password', {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify({ currentPassword, newPassword }),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to update password');
  }
}

export async function removePassword(currentPassword: string): Promise<void> {
  const res = await apiFetch('/api/auth/password', {
    method: 'DELETE',
    headers: getHeaders(),
    body: JSON.stringify({ currentPassword }),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to remove password');
  }
}

export async function fetchSecuritySettings(): Promise<SecuritySettings> {
  const res = await apiFetch('/api/auth/security', { headers: getHeaders(false) });
  return handleResponse<SecuritySettings>(res, 'Failed to load security settings');
}

export async function beginPasskeyRegistration(name: string): Promise<{ options: any; flowToken: string }> {
  const res = await apiFetch('/api/auth/passkeys/register/options', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ name }),
  });
  return handleResponse<{ options: any; flowToken: string }>(res, 'Failed to start passkey registration');
}

export async function finishPasskeyRegistration(flowToken: string, credential: any): Promise<{ passkey: PasskeySummary }> {
  const res = await apiFetch('/api/auth/passkeys/register/verify', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ flowToken, credential }),
  });
  return handleResponse<{ passkey: PasskeySummary }>(res, 'Failed to register passkey');
}

export async function removePasskey(passkeyId: string): Promise<void> {
  const res = await apiFetch(`/api/auth/passkeys/${passkeyId}`, {
    method: 'DELETE',
    headers: getHeaders(),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to remove passkey');
  }
}

// ─── Web Push ─────────────────────────────────────────────────────────────────

export interface PushSubscriptionPayload {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export async function fetchPushConfig(): Promise<{ enabled: boolean; publicKey: string | null }> {
  const res = await apiFetch('/api/push/config', { headers: getHeaders() });
  return handleResponse(res, 'Failed to load notification settings');
}

export async function fetchPushSubscriptionStatus(endpoint: string): Promise<{ subscribed: boolean }> {
  const res = await apiFetch('/api/push/subscriptions/status', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ endpoint }),
  });
  return handleResponse(res, 'Failed to check notification status');
}

export async function savePushSubscription(subscription: PushSubscriptionPayload): Promise<void> {
  const res = await apiFetch('/api/push/subscriptions', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(subscription),
  });
  await handleResponse(res, 'Failed to enable notifications');
}

export async function deletePushSubscription(endpoint: string): Promise<void> {
  const res = await apiFetch('/api/push/subscriptions', {
    method: 'DELETE',
    headers: getHeaders(),
    body: JSON.stringify({ endpoint }),
  });
  await handleResponse(res, 'Failed to disable notifications');
}

export async function sendTestPushNotification(): Promise<{ delivered: number }> {
  const res = await apiFetch('/api/push/test', { method: 'POST', headers: getHeaders() });
  return handleResponse(res, 'Failed to send test notification');
}

export async function beginPasskeyLogin(email?: string): Promise<{ options: any; flowToken: string }> {
  const res = await fetch('/api/auth/passkeys/login/options', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  return handleResponse<{ options: any; flowToken: string }>(res, 'Failed to start passkey login');
}

export async function finishPasskeyLogin(flowToken: string, credential: any): Promise<{ user: User }> {
  const res = await fetch('/api/auth/passkeys/login/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ flowToken, credential }),
  });
  return handleResponse<{ user: User }>(res, 'Failed to finish passkey login');
}

export async function setupTwoFactor(password: string): Promise<{ secret: string; otpauthUri: string; expiresAt: number }> {
  const res = await apiFetch('/api/auth/2fa/setup', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ password }),
  });
  return handleResponse<{ secret: string; otpauthUri: string; expiresAt: number }>(res, 'Failed to set up 2FA');
}

export async function enableTwoFactor(code: string): Promise<void> {
  const res = await apiFetch('/api/auth/2fa/enable', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ code }),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to enable 2FA');
  }
}

export async function disableTwoFactor(password: string, code: string): Promise<void> {
  const res = await apiFetch('/api/auth/2fa/disable', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ password, code }),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to disable 2FA');
  }
}

export async function verifyTwoFactorLogin(tempToken: string, code: string): Promise<{ user: User }> {
  const res = await fetch('/api/auth/2fa/verify-login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tempToken, code }),
  });
  return handleResponse<{ user: User }>(res, 'Failed to verify 2FA login');
}

export async function completeGoogleRegistration(inviteCode: string): Promise<{ user: User; nextUrl: string }> {
  const res = await fetch('/api/auth/google/complete-registration', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ inviteCode }),
  });
  return handleResponse<{ user: User; nextUrl: string }>(res, 'Failed to complete Google registration');
}

// ========== Legacy bulk load (used for initial data fetch) ==========

export async function loadData(): Promise<AppData> {
  const res = await apiFetch('/api/data', { headers: getHeaders(false) });
  return handleResponse<AppData>(res, 'Failed to load data');
}

// ========== Library CRUD ==========

export async function fetchLibraries(page: number = 1, limit: number = 50, q?: string, includeItems: boolean = false, nameOnly: boolean = false, cover: boolean = false, type?: import('./types').LibraryType): Promise<import('./types').PaginatedResult<Library>> {
  const params = new URLSearchParams();
  if (page) params.set('page', page.toString());
  if (limit) params.set('limit', limit.toString());
  if (q) params.set('q', q);
  if (includeItems) params.set('includeItems', 'true');
  if (nameOnly) params.set('nameOnly', 'true');
  if (cover) params.set('cover', 'true');
  if (type) params.set('type', type);

  const res = await apiFetch(`/api/libraries?${params.toString()}`, { headers: getHeaders(false) });
  return handleResponse<import('./types').PaginatedResult<Library>>(res, 'Failed to list libraries');
}

export async function fetchLibrary(id: string): Promise<Library> {
  const res = await apiFetch(`/api/libraries/${id}`, { headers: getHeaders(false) });
  return handleResponse<Library>(res, 'Failed to get library');
}

export interface LibraryTagFilter {
  libraryId: string;
  tags?: string[];
  tagMatchMode?: 'and' | 'or';
}

/**
 * Summaries of the filtered libraries, without their items, and how many items
 * each filter keeps (counts line up with `filters`). Missing libraries are left
 * out of `libraries` and count 0.
 */
export async function fetchLibraryMatchCounts(filters: LibraryTagFilter[]): Promise<{ libraries: Library[]; counts: number[] }> {
  const res = await apiFetch('/api/libraries/match-counts', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ filters }),
  });
  return handleResponse<{ libraries: Library[]; counts: number[] }>(res, 'Failed to count library items');
}

export async function createLibrary(library: { id: string; name: string; description?: string; type: string; agentBlocked?: boolean }): Promise<void> {
  const res = await apiFetch('/api/libraries', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(library),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to create library');
  }
}

export async function updateLibrary(id: string, updates: { name?: string; description?: string; type?: string; agentBlocked?: boolean }): Promise<void> {
  const res = await apiFetch(`/api/libraries/${id}`, {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify(updates),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to update library');
  }
}

export async function deleteLibrary(id: string): Promise<void> {
  const res = await apiFetch(`/api/libraries/${id}`, {
    method: 'DELETE',
    headers: getHeaders(),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to delete library');
  }
}

export async function duplicateLibrary(id: string, name: string): Promise<Library> {
  const res = await apiFetch(`/api/libraries/${id}/duplicate`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ name }),
  });
  return handleResponse<Library>(res, 'Failed to duplicate library');
}

export async function setLibraryPinned(id: string, pinned: boolean): Promise<void> {
  const res = await apiFetch(`/api/libraries/${id}/pin`, {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify({ pinned }),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to update pin state');
  }
}

export async function exportMediaLibraryZip(id: string, fileName: string): Promise<{ taskId: string }> {
  const res = await apiFetch(`/api/libraries/${id}/export`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ packageName: fileName }),
  });
  return handleResponse<{ taskId: string }>(res, 'Failed to export library');
}

export async function fetchLibraryReferences(libraryId: string): Promise<{ id: string; name: string }[]> {
  const res = await apiFetch(`/api/libraries/${libraryId}/references`, { headers: getHeaders(false) });
  return handleResponse<{ id: string; name: string }[]>(res, 'Failed to check library references');
}

export async function removeLibraryReferences(libraryId: string, projectIds?: string[]): Promise<void> {
  const res = await apiFetch(`/api/libraries/${libraryId}/remove-references`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ projectIds }),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to remove library references');
  }
}

// ========== Library Item CRUD ==========

export async function fetchLibraryItems(
  libraryId: string, 
  page: number = 1, 
  limit: number = 25, 
  q?: string, 
  tags: string[] = [],
  sortBy: 'time' | 'name' = 'time',
  sortOrder: 'asc' | 'desc' = 'desc'
): Promise<PaginatedResult<LibraryItem>> {
  const params = new URLSearchParams();
  params.set('page', page.toString());
  params.set('limit', limit.toString());
  params.set('sortBy', sortBy);
  params.set('sortOrder', sortOrder);
  if (q) params.set('q', q);
  tags.forEach((tag) => params.append('tag', tag));
  const res = await apiFetch(`/api/libraries/${libraryId}/items?${params.toString()}`, { headers: getHeaders(false) });
  return handleResponse<PaginatedResult<LibraryItem>>(res, 'Failed to list items');
}

export async function createLibraryItem(libraryId: string, item: LibraryItem): Promise<void> {
  const res = await apiFetch(`/api/libraries/${libraryId}/items`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(item),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to create item');
  }
}

export async function createLibraryItemsBatch(libraryId: string, items: LibraryItem[]): Promise<void> {
  const res = await apiFetch(`/api/libraries/${libraryId}/items/batch`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(items),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to create items batch');
  }
}

export async function copyLibraryItems(libraryId: string, itemIds: string[], destinationLibraryId: string): Promise<{ count: number }> {
  const res = await apiFetch(`/api/libraries/${libraryId}/items/copy`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ itemIds, destinationLibraryId }),
  });
  return handleResponse<{ count: number }>(res, 'Failed to copy items');
}

export async function moveLibraryItems(libraryId: string, itemIds: string[], destinationLibraryId: string): Promise<{ count: number }> {
  const res = await apiFetch(`/api/libraries/${libraryId}/items/move`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ itemIds, destinationLibraryId }),
  });
  return handleResponse<{ count: number }>(res, 'Failed to move items');
}

export async function updateLibraryItem(libraryId: string, itemId: string, updates: Partial<LibraryItem>): Promise<void> {
  const res = await apiFetch(`/api/libraries/${libraryId}/items/${itemId}`, {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify(updates),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to update item');
  }
}


export async function deleteLibraryItem(libraryId: string, itemId: string): Promise<void> {
  const res = await apiFetch(`/api/libraries/${libraryId}/items/${itemId}`, {
    method: 'DELETE',
    headers: getHeaders(),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to delete item');
  }
}

// ========== Project Group CRUD ==========

export async function fetchProjectGroups(
  page: number = 1,
  limit: number = 24,
  q?: string,
): Promise<import('./types').PaginatedResult<import('./types').ProjectGroup>> {
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  if (q) params.set('q', q);
  const res = await apiFetch(`/api/project-groups?${params.toString()}`, { headers: getHeaders(false) });
  return handleResponse<import('./types').PaginatedResult<import('./types').ProjectGroup>>(res, 'Failed to load project groups');
}

/** Every group, page by page: pickers must offer all of them, not only the first page. */
export async function fetchAllProjectGroups(): Promise<import('./types').ProjectGroup[]> {
  const groups: import('./types').ProjectGroup[] = [];
  for (let page = 1; ; page++) {
    const result = await fetchProjectGroups(page, 100);
    groups.push(...result.items);
    if (result.items.length === 0 || page >= result.pages) return groups;
  }
}

export async function fetchProjectGroup(id: string): Promise<import('./types').ProjectGroup> {
  const res = await apiFetch(`/api/project-groups/${encodeURIComponent(id)}`, { headers: getHeaders(false) });
  return handleResponse<import('./types').ProjectGroup>(res, 'Failed to load project group');
}

export async function createProjectGroup(payload: {
  name: string;
  description?: string;
  projectIds?: string[];
}): Promise<import('./types').ProjectGroup> {
  const res = await apiFetch('/api/project-groups', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(payload),
  });
  return handleResponse<import('./types').ProjectGroup>(res, 'Failed to create project group');
}

export async function updateProjectGroup(
  id: string,
  payload: {
    name?: string;
    description?: string | null;
    addProjectIds?: string[];
    removeProjectIds?: string[];
    setProjectIds?: string[];
  },
): Promise<import('./types').ProjectGroup> {
  const res = await apiFetch(`/api/project-groups/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: getHeaders(),
    body: JSON.stringify(payload),
  });
  return handleResponse<import('./types').ProjectGroup>(res, 'Failed to update project group');
}

export async function deleteProjectGroup(id: string): Promise<{ success: boolean; affectedProjects: number }> {
  const res = await apiFetch(`/api/project-groups/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: getHeaders(false),
  });
  return handleResponse<{ success: boolean; affectedProjects: number }>(res, 'Failed to delete project group');
}

// ========== Project Assets ==========

export async function fetchProjectAssets(
  projectId: string,
  options: {
    tab?: 'all' | 'in_use' | 'unused';
    source?: import('./types').ProjectAssetSource;
    kind?: import('./types').ProjectAssetKind;
    q?: string;
    sort?: import('./types').ProjectAssetSort;
    pickable?: boolean;
    page?: number;
    limit?: number;
    refresh?: boolean;
  } = {},
): Promise<import('./types').ProjectAssetsResponse> {
  const params = new URLSearchParams();
  if (options.tab) params.set('tab', options.tab);
  if (options.source) params.set('source', options.source);
  if (options.kind) params.set('kind', options.kind);
  if (options.q) params.set('q', options.q);
  if (options.sort) params.set('sort', options.sort);
  if (options.page) params.set('page', String(options.page));
  if (options.limit) params.set('limit', String(options.limit));
  if (options.pickable) params.set('pickable', '1');
  if (options.refresh) params.set('refresh', '1');
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/assets?${params.toString()}`, { headers: getHeaders(false) });
  return handleResponse<import('./types').ProjectAssetsResponse>(res, 'Failed to load project assets');
}

export async function deleteUnusedProjectAssets(
  projectId: string,
  keys: string[],
): Promise<{ success: boolean; deletedKeys: string[]; skippedReferencedKeys: string[]; freedBytes: number }> {
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/assets/unused/batch`, {
    method: 'DELETE',
    headers: getHeaders(),
    body: JSON.stringify({ keys }),
  });
  return handleResponse<{ success: boolean; deletedKeys: string[]; skippedReferencedKeys: string[]; freedBytes: number }>(res, 'Failed to delete unused assets');
}

// ========== Project Notes CRUD ==========

export async function fetchProjectNotes(
  projectId: string,
  options: { q?: string; pinned?: boolean; sort?: 'updated' | 'created'; page?: number; limit?: number } = {},
): Promise<import('./types').PaginatedResult<import('./types').ProjectNote>> {
  const params = new URLSearchParams();
  if (options.q) params.set('q', options.q);
  if (options.pinned !== undefined) params.set('pinned', String(options.pinned));
  if (options.sort) params.set('sort', options.sort);
  if (options.page) params.set('page', String(options.page));
  if (options.limit) params.set('limit', String(options.limit));
  const qs = params.toString();
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/notes${qs ? `?${qs}` : ''}`, { headers: getHeaders(false) });
  return handleResponse<import('./types').PaginatedResult<import('./types').ProjectNote>>(res, 'Failed to load project notes');
}

export async function fetchProjectNote(projectId: string, noteId: string): Promise<import('./types').ProjectNote> {
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/notes/${encodeURIComponent(noteId)}`, { headers: getHeaders(false) });
  return handleResponse<import('./types').ProjectNote>(res, 'Failed to load project note');
}

export async function createProjectNote(
  projectId: string,
  payload: { title?: string; content: string; pinned?: boolean },
): Promise<import('./types').ProjectNote> {
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/notes`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(payload),
  });
  return handleResponse<import('./types').ProjectNote>(res, 'Failed to create project note');
}

export async function updateProjectNote(
  projectId: string,
  noteId: string,
  payload: { title?: string | null; content?: string; pinned?: boolean },
): Promise<import('./types').ProjectNote> {
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/notes/${encodeURIComponent(noteId)}`, {
    method: 'PATCH',
    headers: getHeaders(),
    body: JSON.stringify(payload),
  });
  return handleResponse<import('./types').ProjectNote>(res, 'Failed to update project note');
}

export async function deleteProjectNote(projectId: string, noteId: string): Promise<void> {
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/notes/${encodeURIComponent(noteId)}`, {
    method: 'DELETE',
    headers: getHeaders(false),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to delete project note');
  }
}

// ========== Project CRUD ==========

export async function fetchProjects(
  page: number = 1,
  limit: number = 50,
  q?: string,
  status?: 'active' | 'archived' | 'all',
  nameOnly: boolean = false,
  /** Leave out each project's cover and storage total. */
  summary: boolean = false,
  /** Filter by project group id, or "none" for ungrouped projects. */
  groupId?: string,
): Promise<import('./types').PaginatedResult<Project>> {
  const params = new URLSearchParams();
  if (page) params.set('page', page.toString());
  if (limit) params.set('limit', limit.toString());
  if (q) params.set('q', q);
  if (status) params.set('status', status);
  if (nameOnly) params.set('nameOnly', 'true');
  if (summary) params.set('summary', 'true');
  if (groupId) params.set('groupId', groupId);

  const res = await apiFetch(`/api/projects?${params.toString()}`, { headers: getHeaders(false) });
  return handleResponse<import('./types').PaginatedResult<Project>>(res, 'Failed to list projects');
}

export async function fetchProject(id: string): Promise<Project> {
  const res = await apiFetch(`/api/projects/${id}`, { headers: getHeaders(false) });
  return handleResponse<Project>(res, 'Failed to get project');
}

export async function fetchProjectWorkflow(id: string): Promise<import('./types').WorkflowItem[]> {
  return (await fetchProjectWorkflowState(id)).items;
}

/** The workflow with its version: pass the version back with a save to show which workflow it changed. */
export async function fetchProjectWorkflowState(id: string): Promise<{ items: import('./types').WorkflowItem[]; workflowHash: string | null }> {
  const res = await apiFetch(`/api/projects/${id}/workflow`, { headers: getHeaders(false) });
  const items = await handleResponse<import('./types').WorkflowItem[]>(res, 'Failed to get project workflow');
  return { items, workflowHash: res.headers.get('X-Workflow-Hash') };
}

/**
 * The version of the workflow each open project shows. A workflow save carries it, and the
 * server refuses the save when the stored workflow has changed since, so a page that is out of
 * date can never replace steps added or edited elsewhere.
 */
const shownWorkflowVersions = new Map<string, string>();
/** Saves per project run one after another, so each carries the version the last one left. */
const projectSaveChains = new Map<string, Promise<unknown>>();

/** Records the version of the workflow a page now shows. */
export function rememberWorkflowVersion(projectId: string, workflowHash: string | null): void {
  if (workflowHash) shownWorkflowVersions.set(projectId, workflowHash);
  else shownWorkflowVersions.delete(projectId);
}

/** The workflow changed elsewhere since it was loaded, so this save was refused; nothing was saved. */
export class WorkflowConflictError extends Error {}

export async function fetchProjectJobs(
  id: string,
  options: { excludeStatus?: string[] } = {},
): Promise<import('./types').Job[]> {
  const params = new URLSearchParams();
  if (options.excludeStatus && options.excludeStatus.length > 0) {
    params.set('excludeStatus', options.excludeStatus.join(','));
  }
  const query = params.toString();
  const res = await apiFetch(`/api/projects/${id}/jobs${query ? `?${query}` : ''}`, { headers: getHeaders(false) });
  return handleResponse<import('./types').Job[]>(res, 'Failed to get project jobs');
}

export async function fetchProjectCompletedJobs(
  id: string,
  options: { page?: number; limit?: number; sort?: 'newest' | 'oldest' } = {},
): Promise<import('./types').PaginatedResult<import('./types').Job>> {
  const params = new URLSearchParams({
    page: (options.page ?? 1).toString(),
    limit: (options.limit ?? 500).toString(),
    sort: options.sort ?? 'newest',
  });
  const res = await apiFetch(`/api/projects/${id}/jobs/completed?${params.toString()}`, { headers: getHeaders(false) });
  return handleResponse<import('./types').PaginatedResult<import('./types').Job>>(res, 'Failed to get completed jobs');
}

export async function fetchProjectJobConfiguration(
  id: string,
  jobId: string,
): Promise<import('./types').JobConfiguration> {
  const res = await apiFetch(`/api/projects/${id}/jobs/${jobId}/configuration`, { headers: getHeaders(false) });
  return handleResponse<import('./types').JobConfiguration>(res, 'Failed to get job configuration');
}

/** Resolve the generation settings behind an album item (via the job that produced it). */
export async function fetchProjectAlbumItemConfiguration(
  id: string,
  itemId: string,
): Promise<import('./types').JobConfiguration> {
  const res = await apiFetch(`/api/projects/${id}/album/${itemId}/configuration`, { headers: getHeaders(false) });
  return handleResponse<import('./types').JobConfiguration>(res, 'Failed to get album item configuration');
}

export type AlbumItemInputs = Required<Pick<import('./types').AlbumItem, 'imageContexts' | 'videoContexts' | 'audioContexts'>>;

export async function fetchAlbumItemInputs(projectId: string, itemId: string, signal?: AbortSignal): Promise<AlbumItemInputs> {
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/album/${encodeURIComponent(itemId)}/inputs`, { headers: getHeaders(false), signal });
  return handleResponse<AlbumItemInputs>(res, 'Failed to get album inputs');
}

/** An image's size in pixels, for items that do not have it yet. */
export async function fetchAlbumItemDimensions(projectId: string, itemId: string, signal?: AbortSignal): Promise<{ width: number; height: number }> {
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/album/${encodeURIComponent(itemId)}/dimensions`, { headers: getHeaders(false), signal });
  return handleResponse<{ width: number; height: number }>(res, 'Failed to read the image size');
}

export async function deleteProjectJob(id: string, jobId: string): Promise<void> {
  const res = await apiFetch(`/api/projects/${id}/jobs/${jobId}`, {
    method: 'DELETE',
    headers: getHeaders(false),
  });
  await handleResponse<{ success: boolean }>(res, 'Failed to delete job');
}

export interface PromptLimitOverflow {
  limit: PromptLimitMeta;
  affectedCount: number;
  longestPromptLength: number;
}

/** Why a workflow's combinations cannot become drafts. */
export type DraftProblem =
  | { code: 'civitai_prompt_required' }
  | { code: 'civitai_text_only'; engine: string }
  | { code: 'upscale_one_input'; input: 'image' | 'video'; model: string }
  | RunnerLoraProblem;

/**
 * Build drafts on the server from the project's saved workflow and settings.
 * When prompts run past the model's limit and no decision was sent, nothing is
 * created and the overflow comes back instead; send the same seed again with a
 * decision to get the same drafts. A workflow that cannot be drafted comes
 * back as a problem, with nothing created.
 */
export async function generateProjectDrafts(
  id: string,
  request: { count: number; seed: number; promptLimitDecision?: 'truncate' | 'keep' },
): Promise<{ created: number } | { promptLimit: PromptLimitOverflow } | { problem: DraftProblem }> {
  const res = await apiFetch(`/api/projects/${id}/jobs/generate`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(request),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 409 && data?.promptLimit) return { promptLimit: data.promptLimit };
  if (res.status === 422 && data?.problem) return { problem: data.problem };
  if (!res.ok) throw new Error(data?.error || 'Failed to add drafts');
  return { created: data.created ?? 0 };
}

export interface RemixSourceInfo {
  id: string;
  width?: number;
  height?: number;
  format?: 'png' | 'jpeg' | 'webp';
}

/** Pixel size and format of album images, read from their files. */
export async function inspectAlbumRemix(projectId: string, itemIds: string[], signal?: AbortSignal): Promise<RemixSourceInfo[]> {
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/album/remix/inspect`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ itemIds }),
    signal,
  });
  return (await handleResponse<{ items: RemixSourceInfo[] }>(res, 'Failed to read the images')).items;
}

export interface AlbumRemixRequest {
  itemIds: string[];
  /** Storage key of an edited copy (cropped or drawn on) to use as the input instead of the item's own image; one item only. */
  sourceImage?: string;
  prompt: string;
  providerId: string;
  modelConfigId: string;
  /** A ratio the model offers, or `source` to match each image. */
  aspectRatio: string;
  quality?: string;
  /** `png`, `jpeg`, `webp`, or `source` to keep each image's own. */
  format: string;
  background?: string;
}

/** Stage one image-to-image draft per album item. */
export async function createAlbumRemixDrafts(projectId: string, request: AlbumRemixRequest): Promise<{ created: number }> {
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/album/remix`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(request),
  });
  return handleResponse<{ created: number }>(res, 'Failed to add remix drafts');
}

export async function deleteProjectJobs(id: string, jobIds: string[]): Promise<{ deleted: number }> {
  const res = await apiFetch(`/api/projects/${id}/jobs/delete-batch`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ jobIds }),
  });
  return handleResponse<{ success: boolean; deleted: number }>(res, 'Failed to delete jobs');
}

export async function fetchProjectAlbum(
  id: string,
  options: {
    page?: number;
    limit?: number;
    sort?: import('./types').AlbumItemSort;
    aspectRatios?: string[];
    tags?: string[];
    tagMatch?: import('./types').AlbumTagMatch;
    q?: string;
  } = {},
): Promise<import('./types').AlbumPageResult> {
  const params = new URLSearchParams({
    page: (options.page ?? 1).toString(),
    limit: (options.limit ?? 500).toString(),
    sort: options.sort ?? 'newest',
  });
  if (options.aspectRatios && options.aspectRatios.length > 0) {
    params.set('aspectRatios', options.aspectRatios.join(','));
  }
  if (options.tags && options.tags.length > 0) {
    params.set('tags', options.tags.join(','));
    if (options.tagMatch === 'any') params.set('tagMatch', 'any');
  }
  if (options.q) params.set('q', options.q);
  const res = await apiFetch(`/api/projects/${id}/album?${params.toString()}`, { headers: getHeaders(false) });
  return handleResponse<import('./types').AlbumPageResult>(res, 'Failed to get project album');
}

export async function fetchQueueStatus(view: QueueMonitorView): Promise<QueueMonitorStatus> {
  const params = new URLSearchParams({ view });
  const res = await apiFetch(`/api/queue-status?${params.toString()}`, { headers: getHeaders(false) });
  return handleResponse<QueueMonitorStatus>(res, 'Failed to load queue status');
}

/** A later page of a project's or provider's jobs in the queue monitor; the first comes with the status. */
export async function fetchQueueJobs(scope: { projectId: string } | { providerId: string }, page: number): Promise<QueueMonitorJobPage> {
  const params = new URLSearchParams({ ...scope, page: String(page) });
  const res = await apiFetch(`/api/queue-status/jobs?${params.toString()}`, { headers: getHeaders(false) });
  return handleResponse<QueueMonitorJobPage>(res, 'Failed to load queue jobs');
}

export async function clearFailedQueueJobs(scope: { projectId?: string; providerId?: string } = {}): Promise<{ cleared: number; resumedProjects: number }> {
  const params = new URLSearchParams();
  if (scope.projectId) params.set('projectId', scope.projectId);
  if (scope.providerId) params.set('providerId', scope.providerId);
  const query = params.toString();
  const res = await apiFetch(`/api/queue-status/failed${query ? `?${query}` : ''}`, {
    method: 'DELETE',
    headers: getHeaders(false),
  });
  return handleResponse<{ cleared: number; resumedProjects: number }>(res, 'Failed to clear failed jobs');
}

export async function createProject(project: Project): Promise<void> {
  const res = await apiFetch('/api/projects', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(project),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to create project');
  }
}

export async function updateProject(id: string, updates: Partial<Project>, options: { ifWorkflowHash?: string | null } = {}): Promise<void> {
  const run = async () => {
    const sendsWorkflow = updates.workflow !== undefined;
    const ifWorkflowHash = options.ifWorkflowHash !== undefined ? options.ifWorkflowHash : shownWorkflowVersions.get(id);
    const res = await apiFetch(`/api/projects/${id}`, {
      method: 'PUT',
      headers: getHeaders(),
      body: JSON.stringify(sendsWorkflow && ifWorkflowHash ? { ...updates, ifWorkflowHash } : updates),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 409 && (data.code === 'workflow_conflict' || data.code === 'workflow_wipe')) {
      throw new WorkflowConflictError(data.error || 'The workflow was changed elsewhere.');
    }
    if (!res.ok) throw new Error(data.error || 'Failed to update project');
    if (sendsWorkflow && typeof data.workflowHash === 'string') shownWorkflowVersions.set(id, data.workflowHash);
  };
  const next = (projectSaveChains.get(id) ?? Promise.resolve()).catch(() => undefined).then(run);
  projectSaveChains.set(id, next);
  return next;
}

export interface ComfyConnectionResult {
  ok: boolean;
  url?: string;
  version?: string;
  device?: string;
  vramTotal?: number;
  vramFree?: number;
  error?: string;
}

/** Ask the server to reach a ComfyUI instance — generation runs from there. */
export async function testComfyConnection(url: string, password?: string): Promise<ComfyConnectionResult> {
  const res = await apiFetch('/api/comfyui/test', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ url, password }),
  });
  return handleResponse<ComfyConnectionResult>(res, 'Failed to test the ComfyUI connection');
}

/**
 * Look up a Civitai model by its page link or AIR, with the token of one of the
 * user's Civitai providers.
 */
export async function resolveCivitaiResource(providerId: string, value: string): Promise<CivitaiResource> {
  const res = await apiFetch('/api/civitai/resolve', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ providerId, value }),
  });
  return handleResponse<CivitaiResource>(res, 'Failed to look up the Civitai model');
}

/** Search Civitai's catalog for checkpoints, or for LoRAs and embeddings. */
export async function searchCivitaiModels(providerId: string, query: string, slot: 'checkpoint' | 'lora', baseModels?: string[]): Promise<CivitaiSearchResult[]> {
  const res = await apiFetch('/api/civitai/search', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ providerId, query, slot, ...(baseModels?.length ? { baseModels } : {}) }),
  });
  return handleResponse<CivitaiSearchResult[]>(res, 'Failed to search Civitai');
}

export type StartProjectJobsRequest =
  | { mode: 'allDrafts' }
  | { mode: 'selected'; jobIds: string[] };

export async function startProjectJobs(projectId: string, request: StartProjectJobsRequest): Promise<{ started: number }> {
  const res = await apiFetch(`/api/projects/${projectId}/jobs/start`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(request),
  });
  return handleResponse<{ success: boolean; started: number }>(res, 'Failed to start project jobs');
}

export async function deleteProject(id: string): Promise<void> {
  const res = await apiFetch(`/api/projects/${id}`, {
    method: 'DELETE',
    headers: getHeaders(),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to delete project');
  }
}

export interface OrphanFile {
  key: string;
  url: string;
  size?: number;
}

export async function fetchProjectOrphans(projectId: string): Promise<OrphanFile[]> {
  const res = await apiFetch(`/api/projects/${projectId}/orphans`, { headers: getHeaders(false) });
  return handleResponse<OrphanFile[]>(res, 'Failed to fetch orphan files');
}

export async function deleteProjectOrphansBatch(projectId: string, keys: string[]): Promise<void> {
  const res = await apiFetch(`/api/projects/${projectId}/orphans/batch`, {
    method: 'DELETE',
    headers: getHeaders(),
    body: JSON.stringify({ keys }),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to delete orphan files');
  }
}

// ========== Image Storage ==========

export async function saveImage(base64: string, projectId: string): Promise<{
  key: string;
  url: string;
  thumbnailKey: string;
  thumbnailUrl: string;
  optimizedKey: string;
  optimizedUrl: string;
  size: number;
}> {
  const res = await apiFetch('/api/images', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ base64, projectId }),
  });
  return handleResponse<{
    key: string;
    url: string;
    thumbnailKey: string;
    thumbnailUrl: string;
    optimizedKey: string;
    optimizedUrl: string;
    size: number;
  }>(res, 'Failed to save image');
}

export async function saveVideo(base64: string, projectId: string): Promise<{
  key: string;
  url: string;
  thumbnailKey: string;
  thumbnailUrl: string;
  optimizedKey: string;
  optimizedUrl: string;
  size: number;
}> {
  const res = await apiFetch('/api/videos', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ base64, projectId }),
  });
  return handleResponse<{
    key: string;
    url: string;
    thumbnailKey: string;
    thumbnailUrl: string;
    optimizedKey: string;
    optimizedUrl: string;
    size: number;
  }>(res, 'Failed to save video');
}

export async function saveAudio(base64: string, projectId: string): Promise<{
  key: string;
  url: string;
  size: number;
}> {
  const res = await apiFetch('/api/audios', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ base64, projectId }),
  });
  return handleResponse<{
    key: string;
    url: string;
    size: number;
  }>(res, 'Failed to save audio');
}

/** Adds a file from the user's device to a project's album (image, video or audio, by the album's kind). */
export async function uploadAlbumFile(projectId: string, file: File): Promise<{ id: string; kind: 'image' | 'video' | 'audio' }> {
  const form = new FormData();
  form.append('file', file, file.name);
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/album/uploads`, {
    method: 'POST',
    body: form,
  });
  return handleResponse<{ id: string; kind: 'image' | 'video' | 'audio' }>(res, 'Failed to upload the file');
}

/**
 * Returns an image URL safe for use in <img> tags.
 * All image URLs from the API are already presigned MinIO URLs (starting with 'http').
 * This function is a passthrough — it throws if a bare S3 key is passed, because
 * that means someone forgot to presign it server-side.
 *
 * DO NOT add fallback proxy logic here. The /api/images/view endpoint has been deleted.
 * All signing must happen server-side before data reaches the client.
 */
export function imageDisplayUrl(value: string): string {
  if (!value) return value;
  if (value.startsWith('http') || value.startsWith('data:')) return value;
  // If we get here, a bare S3 key escaped the server without being presigned.
  console.error('[imageDisplayUrl] Received a bare S3 key — must be presigned server-side:', value);
  return value; // return as-is so the UI doesn't crash, but log the bug
}

export async function renameProjectFolder(oldId: string, newId: string): Promise<void> {
  const res = await apiFetch('/api/projects/rename', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ oldId, newId }),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to rename project folder');
  }
}

// ========== Admin ==========

export async function getUsers(params: {
  q?: string;
  role?: UserRole | 'all';
  status?: UserStatus | 'all';
  page?: number;
  pageSize?: number;
  sortBy?: 'createdAt' | 'lastLoginAt' | 'email';
  sortOrder?: 'asc' | 'desc';
} = {}): Promise<PaginatedResult<UserSummary>> {
  const search = new URLSearchParams();
  if (params.q) search.set('q', params.q);
  if (params.role && params.role !== 'all') search.set('role', params.role);
  if (params.status && params.status !== 'all') search.set('status', params.status);
  if (params.page) search.set('page', params.page.toString());
  if (params.pageSize) search.set('pageSize', params.pageSize.toString());
  if (params.sortBy) search.set('sortBy', params.sortBy);
  if (params.sortOrder) search.set('sortOrder', params.sortOrder);

  const res = await apiFetch(`/api/admin/users?${search.toString()}`, { headers: getHeaders(false) });
  return handleResponse<PaginatedResult<UserSummary>>(res, 'Failed to load users');
}

export async function createUser(data: {
  email: string;
  password: string;
  role: UserRole;
  status: UserStatus;
  storageLimit: number;
}): Promise<{ user: User }> {
  const res = await apiFetch('/api/admin/users', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(data),
  });
  return handleResponse<{ user: User }>(res, 'Failed to create user');
}

export async function getUserDetail(id: string): Promise<UserDetail> {
  const res = await apiFetch(`/api/admin/users/${id}`, { headers: getHeaders(false) });
  return handleResponse<UserDetail>(res, 'Failed to load user detail');
}

export async function updateUserRole(id: string, role: UserRole): Promise<void> {
  const res = await apiFetch(`/api/admin/users/${id}/role`, {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify({ role }),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to update role');
  }
}

export async function updateUserStorageLimit(id: string, limit: number): Promise<void> {
  const res = await apiFetch(`/api/admin/users/${id}/storage-limit`, {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify({ limit }),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to update storage limit');
  }
}

export async function updateUserStatus(id: string, status: UserStatus): Promise<void> {
  const res = await apiFetch(`/api/admin/users/${id}/status`, {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify({ status }),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to update user status');
  }
}

export async function adminResetUserPassword(id: string, newPassword: string): Promise<void> {
  const res = await apiFetch(`/api/admin/users/${id}/password`, {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify({ newPassword }),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to reset password');
  }
}

export async function getAdminInvites(): Promise<InviteCode[]> {
  const res = await apiFetch('/api/admin/invites', { headers: getHeaders(false) });
  const data = await handleResponse<{ items: InviteCode[] }>(res, 'Failed to load invite codes');
  return data.items;
}

export async function createAdminInvite(input?: { note?: string; maxUses?: number; membershipTier?: InviteCode['membershipTier'] }): Promise<InviteCode> {
  const res = await apiFetch('/api/admin/invites', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(input ?? {}),
  });
  const data = await handleResponse<{ invite: InviteCode }>(res, 'Failed to create invite code');
  return data.invite;
}

export async function deleteAdminInvite(id: string): Promise<void> {
  const res = await apiFetch(`/api/admin/invites/${id}`, {
    method: 'DELETE',
    headers: getHeaders(),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to delete invite code');
  }
}

// ========== Providers ==========

export async function fetchProviders(): Promise<Provider[]> {
  const res = await apiFetch('/api/providers', { headers: getHeaders(false) });
  return handleResponse<Provider[]>(res, 'Failed to list providers');
}

export async function fetchProvider(id: string): Promise<Provider> {
  const res = await apiFetch(`/api/providers/${id}`, { headers: getHeaders(false) });
  return handleResponse<Provider>(res, 'Failed to load provider');
}

export async function createProvider(data: {
  name: string;
  type: ProviderType;
  apiKey?: string;
  apiSecret?: string;
  apiUrl?: string;
  concurrency?: number;
  customModels?: CustomModelAlias[];
  modelSettings?: ProviderModelSettings;
}): Promise<string> {
  const res = await apiFetch('/api/providers', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(data),
  });
  const result = await handleResponse<{ id: string }>(res, 'Failed to create provider');
  return result.id;
}

export async function updateProvider(
  id: string,
  updates: { name?: string; type?: ProviderType; apiKey?: string; apiSecret?: string; apiUrl?: string | null; concurrency?: number; customModels?: CustomModelAlias[]; modelSettings?: ProviderModelSettings }
): Promise<void> {
  const res = await apiFetch(`/api/providers/${id}`, {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify(updates),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to update provider');
  }
}

export async function deleteProvider(id: string): Promise<void> {
  const res = await apiFetch(`/api/providers/${id}`, {
    method: 'DELETE',
    headers: getHeaders(),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to delete provider');
  }
}

export interface AzureFoundrySyncResult {
  provider: Provider;
  totalDiscovered: number;
  matched: { modelConfigId: string; modelName: string; deploymentId: string; baseModel?: string }[];
  unmatched: { deploymentId: string; baseModel?: string }[];
}

export async function syncAzureFoundryDeployments(id: string): Promise<AzureFoundrySyncResult> {
  const res = await apiFetch(`/api/providers/${id}/sync-deployments`, {
    method: 'POST',
    headers: getHeaders(),
  });
  return handleResponse<AzureFoundrySyncResult>(res, 'Failed to sync Azure Foundry deployments');
}

export interface OpenRouterCatalogItem {
  modelConfigId: string;
  name: string;
  category: 'text' | 'image' | 'video' | 'audio';
  modelId: string;
  liveMatched: boolean;
  contextLength?: number;
  supportsTools?: boolean;
  supportsVision?: boolean;
  isFree?: boolean;
}

export interface OpenRouterCatalogResponse {
  live: boolean;
  liveTotal: number;
  adaptedTotal: number;
  items: OpenRouterCatalogItem[];
  error?: string;
}

export async function fetchOpenRouterCatalog(
  id: string,
  options?: { q?: string; refresh?: boolean },
): Promise<OpenRouterCatalogResponse> {
  const params = new URLSearchParams();
  if (options?.q?.trim()) params.set('q', options.q.trim());
  if (options?.refresh) params.set('refresh', '1');
  const qs = params.toString();
  const res = await apiFetch(`/api/providers/${id}/openrouter-catalog${qs ? `?${qs}` : ''}`, {
    headers: getHeaders(),
  });
  return handleResponse<OpenRouterCatalogResponse>(res, 'Failed to fetch OpenRouter catalog');
}

export interface ProviderModelInfo {
  id: string;
  name: string;
  description?: string;
  category: 'text' | 'image' | 'video' | 'audio';
  supported: boolean;
}

export async function fetchProviderModels(providerId: string): Promise<{ models: ProviderModelInfo[]; error?: string }> {
  const res = await apiFetch(`/api/providers/${providerId}/models`, { headers: getHeaders(false) });
  return handleResponse<{ models: ProviderModelInfo[]; error?: string }>(res, 'Failed to list provider models');
}

export interface ProviderVoice {
  id: string;
  displayName?: string;
  languageCode?: string;
  regionCode?: string;
  accent?: string;
  gender?: string;
  pitch?: string;
  persona?: string;
  description?: string;
}

export async function fetchProviderVoices(providerId: string): Promise<{ voices: ProviderVoice[] }> {
  const res = await apiFetch(`/api/providers/${providerId}/voices`, { headers: getHeaders(false) });
  return handleResponse<{ voices: ProviderVoice[] }>(res, 'Failed to list provider voices');
}

// ========== AI Generation ==========

export async function generateImage(params: {
  providerId: string;
  prompt: string;
  aspectRatio?: string;
  imageSize?: string;
  refImage?: string;
}): Promise<{ image: string }> {
  const res = await apiFetch('/api/generate', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(params),
  });
  return handleResponse<{ image: string }>(res, 'Failed to generate image');
}

export async function runProjectWorkflow(projectId: string): Promise<void> {
  const res = await apiFetch(`/api/projects/${projectId}/run`, {
    method: 'POST',
    headers: getHeaders(),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to run project workflow');
  }
}

// ========== Trash CRUD ==========

export async function fetchTrash(): Promise<TrashItem[]> {
  const res = await apiFetch('/api/trash', { headers: getHeaders(false) });
  return handleResponse<TrashItem[]>(res, 'Failed to fetch trash');
}

export async function moveToTrash(projectId: string, itemId: string): Promise<void> {
  const res = await apiFetch(`/api/projects/${projectId}/album/${itemId}/trash`, {
    method: 'POST',
    headers: getHeaders(),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to move item to trash');
  }
}

export async function moveToTrashBatch(projectId: string, ids: string[]): Promise<void> {
  const res = await apiFetch(`/api/projects/${projectId}/album/trash-batch`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ ids }),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to move items to trash');
  }
}

// ========== Library Trash ==========

async function libraryTrashRequest(path: string, method: string, ids: string[] | undefined, fallback: string): Promise<void> {
  const res = await apiFetch(path, {
    method,
    headers: getHeaders(),
    body: ids ? JSON.stringify({ ids }) : undefined,
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || fallback);
  }
}

/** Deleted library items, shaped like album trash: projectId and projectName hold the library's. */
export async function fetchLibraryTrash(): Promise<TrashItem[]> {
  const res = await apiFetch('/api/library-trash', { headers: getHeaders(false) });
  return handleResponse<TrashItem[]>(res, 'Failed to fetch trash');
}

export function moveLibraryItemsToTrash(libraryId: string, ids: string[]): Promise<void> {
  return libraryTrashRequest(`/api/libraries/${libraryId}/items/trash-batch`, 'POST', ids, 'Failed to move items to trash');
}

export function restoreLibraryTrash(ids: string[]): Promise<void> {
  return libraryTrashRequest('/api/library-trash/restore', 'POST', ids, 'Failed to restore items');
}

export function deleteLibraryTrash(ids: string[]): Promise<void> {
  return libraryTrashRequest('/api/library-trash/batch', 'DELETE', ids, 'Failed to delete items');
}

export function emptyLibraryTrash(): Promise<void> {
  return libraryTrashRequest('/api/library-trash/empty', 'DELETE', undefined, 'Failed to empty trash');
}

/** Every tag used in one project's album, with per-tag item counts. */
export async function fetchAlbumTagCounts(projectId: string): Promise<import('./types').AlbumTagCount[]> {
  const res = await apiFetch(`/api/projects/${projectId}/album/tags`, { headers: getHeaders(false) });
  const data = await handleResponse<{ tagCounts: import('./types').AlbumTagCount[] }>(res, 'Failed to get album tags');
  return data.tagCounts || [];
}

/** Replace one album item's tags. */
export async function updateAlbumItemTags(projectId: string, itemId: string, tags: string[]): Promise<AlbumItem> {
  const res = await apiFetch(`/api/projects/${projectId}/album/${itemId}/tags`, {
    method: 'PATCH',
    headers: getHeaders(),
    body: JSON.stringify({ tags }),
  });
  return handleResponse<AlbumItem>(res, 'Failed to update tags');
}

/**
 * Add, remove or replace tags across many album items. Pass `allAlbumItems` to
 * apply to everything the given filters select rather than a fixed id list.
 */
export async function batchUpdateAlbumTags(
  projectId: string,
  options: {
    itemIds?: string[];
    allAlbumItems?: boolean;
    add?: string[];
    remove?: string[];
    replace?: string[];
    aspectRatios?: string[];
    filterTags?: string[];
    tagMatch?: import('./types').AlbumTagMatch;
    q?: string;
  },
): Promise<{ updated: number; tagCounts: import('./types').AlbumTagCount[] }> {
  const res = await apiFetch(`/api/projects/${projectId}/album/tags-batch`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(options),
  });
  return handleResponse<{ success: boolean; updated: number; tagCounts: import('./types').AlbumTagCount[] }>(
    res,
    'Failed to update tags',
  );
}

export type RawPurgeSkipReason = 'not_image' | 'already_purged' | 'in_use' | 'name_taken' | 'transparent';

/** Which album items a raw purge covers: these ids, or everything the filters match. */
export interface RawPurgeScope {
  itemIds?: string[];
  all?: boolean;
  aspectRatios?: string[];
  tags?: string[];
  tagMatch?: import('./types').AlbumTagMatch;
  q?: string;
}

export interface RawPurgePreview {
  eligible: number;
  savedBytes: number;
  skipped: Partial<Record<RawPurgeSkipReason, number>>;
  exportInProgress: boolean;
  latestBundle: { createdAt: number; savedToDrive: boolean } | null;
}

export interface RawPurgeResult {
  purged: number;
  savedBytes: number;
  skipped: Partial<Record<RawPurgeSkipReason, number>>;
  failed: number;
}

export async function previewRawPurge(projectId: string, scope: RawPurgeScope): Promise<RawPurgePreview> {
  const res = await apiFetch(`/api/projects/${projectId}/album/purge-raw/preview`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(scope),
  });
  return handleResponse<RawPurgePreview>(res, 'Failed to check the originals');
}

export async function purgeRawImages(projectId: string, scope: RawPurgeScope): Promise<RawPurgeResult> {
  const res = await apiFetch(`/api/projects/${projectId}/album/purge-raw`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(scope),
  });
  return handleResponse<RawPurgeResult>(res, 'Failed to remove the originals');
}

export async function renameAlbumItem(projectId: string, itemId: string, filename: string): Promise<AlbumItem> {
  const res = await apiFetch(`/api/projects/${projectId}/album/${itemId}/filename`, {
    method: 'PATCH',
    headers: getHeaders(),
    body: JSON.stringify({ filename }),
  });
  return handleResponse<AlbumItem>(res, 'Failed to rename album item');
}

export async function restoreTrashItem(id: string): Promise<void> {
  const res = await apiFetch(`/api/trash/${id}/restore`, {
    method: 'POST',
    headers: getHeaders(),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to restore item');
  }
}

export async function restoreTrashBatch(ids: string[]): Promise<void> {
  const res = await apiFetch('/api/trash/restore-batch', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ ids }),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to restore items');
  }
}

export async function deleteTrashPermanently(id: string): Promise<void> {
  const res = await apiFetch(`/api/trash/${id}`, {
    method: 'DELETE',
    headers: getHeaders(),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to delete item permanently');
  }
}

export async function deleteTrashBatch(ids: string[]): Promise<void> {
  const res = await apiFetch('/api/trash/batch', {
    method: 'DELETE',
    headers: getHeaders(),
    body: JSON.stringify({ ids }),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to delete items permanently');
  }
}

export async function emptyTrash(): Promise<void> {
  const res = await apiFetch('/api/trash/empty', {
    method: 'DELETE',
    headers: getHeaders(),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to empty trash');
  }
}

// ========== Projects in the recycle bin ==========

export async function fetchTrashedProjects(): Promise<TrashedProject[]> {
  const res = await apiFetch('/api/trash/projects', { headers: getHeaders(false) });
  return handleResponse<TrashedProject[]>(res, 'Failed to fetch projects in the recycle bin');
}

export async function restoreTrashedProjects(ids: string[]): Promise<{ count: number; ids: string[] }> {
  const res = await apiFetch('/api/trash/projects/restore', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ ids }),
  });
  return handleResponse<{ count: number; ids: string[] }>(res, 'Failed to restore projects');
}

export async function deleteTrashedProjects(ids: string[]): Promise<{ count: number }> {
  const res = await apiFetch('/api/trash/projects/batch', {
    method: 'DELETE',
    headers: getHeaders(),
    body: JSON.stringify({ ids }),
  });
  return handleResponse<{ count: number }>(res, 'Failed to delete projects');
}

export type AlbumExportVersion = 'raw' | 'optimized';

export async function startAlbumExport(
  projectId: string,
  itemIds?: string[],
  packageName?: string,
  exportVersion: AlbumExportVersion = 'raw',
  options: { watermarkSettings?: PostWatermarkSettings; includeUltraHdr?: boolean; maxDimension?: number } = {},
): Promise<{ taskId: string }> {
  const res = await apiFetch(`/api/projects/${projectId}/export`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ itemIds, packageName, exportVersion, ...options }),
  });
  return handleResponse<{ taskId: string }>(res, 'Failed to start export');
}

/**
 * Copy album items into a library of the matching type. With `move` the items
 * then leave the album for the recycle bin; a move takes an explicit
 * `itemIds` list only.
 */
export async function copyAlbumToLibrary(
  projectId: string,
  params: {
    itemIds?: string[];
    allAlbumItems?: boolean;
    version?: 'raw' | 'optimized';
    destinationLibraryId?: string;
    newLibraryName?: string;
    move?: boolean;
  }
): Promise<{ libraryId: string; libraryName: string; copiedItems: number; movedItems: number }> {
  const res = await apiFetch(`/api/projects/${projectId}/album/copy-to-library`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(params),
  });
  return handleResponse<{ libraryId: string; libraryName: string; copiedItems: number; movedItems: number }>(
    res,
    'Failed to copy to library',
  );
}

/**
 * Copy album items into another project of the same type, with the jobs and
 * files behind them, under new ids. Pass `destinationProjectId` for an
 * existing project or `newProjectName` to create one.
 */
export async function copyAlbumItemsToProject(
  projectId: string,
  params: {
    itemIds?: string[];
    allAlbumItems?: boolean;
    destinationProjectId?: string;
    newProjectName?: string;
  }
): Promise<{ projectId: string; projectName: string; createdProject: boolean; copiedItems: number; copiedJobs: number }> {
  const res = await apiFetch(`/api/projects/${projectId}/album/copy-to-project`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(params),
  });
  return handleResponse<{ projectId: string; projectName: string; createdProject: boolean; copiedItems: number; copiedJobs: number }>(
    res,
    'Failed to copy album items',
  );
}

/**
 * Move album items to another project, taking the job records behind them —
 * and the files and reusable workflow those jobs reference — along with them.
 * Pass `destinationProjectId` for an existing project or `newProjectName` to
 * create one of the same type.
 */
export async function moveAlbumItemsToProject(
  projectId: string,
  params: {
    itemIds: string[];
    destinationProjectId?: string;
    newProjectName?: string;
    newProjectId?: string;
  }
): Promise<{
  projectId: string;
  projectName: string;
  createdProject: boolean;
  movedItems: number;
  movedJobs: number;
  movedFiles: number;
}> {
  const res = await apiFetch(`/api/projects/${projectId}/album/move-to-project`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(params),
  });
  return handleResponse<{
    projectId: string;
    projectName: string;
    createdProject: boolean;
    movedItems: number;
    movedJobs: number;
    movedFiles: number;
  }>(res, 'Failed to move album items');
}

export interface MergeProjectResult {
  projectId: string;
  projectName: string;
  mergedJobs: number;
  mergedItems: number;
  mergedBatches: number;
  mergedTrash: number;
  movedFiles: number;
  missingFiles: number;
  removedFiles: number;
  sourceDeleted: boolean;
}

/**
 * Merge a project into another of the same type: all its jobs, album items
 * and trashed album items move over with the files they reference. The
 * workflow stays behind. Refused while a job is queued or running.
 */
export async function mergeProjectInto(
  projectId: string,
  params: { targetProjectId: string; deleteSource?: boolean },
): Promise<MergeProjectResult> {
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/merge-into`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(params),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    // `code` tells the dialog which refusal this was: 'merge_blocked' or 'merge_conflict'.
    throw Object.assign(new Error(data?.error || 'Failed to merge project'), { code: typeof data?.code === 'string' ? data.code : undefined });
  }
  return res.json();
}

export async function fetchExportStatus(projectId: string, taskId: string): Promise<ExportTask> {
  const res = await apiFetch(`/api/projects/${projectId}/export/${taskId}`, { headers: getHeaders(false) });
  return handleResponse<ExportTask>(res, 'Failed to get export status');
}

export async function fetchProjectExports(projectId: string): Promise<ExportTask[]> {
  const res = await apiFetch(`/api/projects/${projectId}/exports`, { headers: getHeaders(false) });
  return handleResponse<ExportTask[]>(res, 'Failed to list exports');
}

export async function fetchProductExports(taskId: string): Promise<ExportTask> {
  const res = await apiFetch(`/api/exports/${taskId}`, { headers: getHeaders(false) });
  return handleResponse<ExportTask>(res, 'Failed to fetch export');
}

export async function fetchAllExports(page: number = 1, pageSize: number = 20): Promise<{ items: ExportTask[]; total: number; page: number; pages: number }> {
  const url = new URL('/api/exports', window.location.origin);
  url.searchParams.set('page', page.toString());
  url.searchParams.set('pageSize', pageSize.toString());

  const res = await apiFetch(url.toString(), { headers: getHeaders(false) });
  return handleResponse<{ items: ExportTask[]; total: number; page: number; pages: number }>(res, 'Failed to list all exports');
}

export async function deleteExport(taskId: string): Promise<void> {
  const res = await apiFetch(`/api/exports/${taskId}`, {
    method: 'DELETE',
    headers: getHeaders(),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to delete export');
  }
}

/** What a leftover file in the export bucket is. */
export type OrphanKind = 'export' | 'exportUpload' | 'import' | 'importUpload' | 'gumroadCover';

/** A file in the export bucket that nothing will use again, or an upload that never finished. */
export interface OrphanArchive {
  /** Unique per entry; what deleting takes. */
  id: string;
  key: string;
  /** What the file is: see `OrphanKind`. */
  kind: OrphanKind;
  /** Set for an upload that never finished: its parts take space but it is not a file. */
  uploadId?: string;
  userId: string;
  /** Null when the account no longer exists. */
  ownerEmail: string | null;
  name: string;
  size: number;
  lastModified: string;
}

/** Admin: every account's orphaned archives, or only `userId`'s. */
export async function fetchExportOrphans(userId?: string): Promise<OrphanArchive[]> {
  const query = userId ? `?userId=${encodeURIComponent(userId)}` : '';
  const res = await apiFetch(`/api/admin/export-orphans${query}`, { headers: getHeaders(false) });
  return handleResponse<OrphanArchive[]>(res, 'Failed to scan for orphaned archives');
}

export async function deleteExportOrphans(ids: string[]): Promise<{ deleted: string[]; bytes: number }> {
  const res = await apiFetch('/api/admin/export-orphans', {
    method: 'DELETE',
    headers: getHeaders(),
    body: JSON.stringify({ ids }),
  });
  return handleResponse<{ deleted: string[]; bytes: number }>(res, 'Failed to delete orphaned archives');
}

/** Rename a finished archive; the new name is also the folder it unzips into. */
export async function renameExport(taskId: string, packageName: string): Promise<ExportTask> {
  const res = await apiFetch(`/api/exports/${taskId}`, {
    method: 'PATCH',
    headers: getHeaders(),
    body: JSON.stringify({ packageName }),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to rename export');
  }
  return res.json();
}

/** @deprecated use deleteExport(taskId) instead */
export async function deleteProjectExport(projectId: string, taskId: string): Promise<void> {
  return deleteExport(taskId);
}

// ========== Project bundles (export / import a whole project) ==========

/**
 * Package a whole project — settings, workflow, album and their media — into
 * one portable .zip. The archive shows up in the normal exports list.
 */
export async function startProjectBundleExport(
  projectId: string,
  packageName?: string,
): Promise<{ taskId: string }> {
  const res = await apiFetch(`/api/projects/${projectId}/export-bundle`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ packageName }),
  });
  return handleResponse<{ taskId: string }>(res, 'Failed to start project export');
}

type BundleUploadOptions = { onProgress?: (percent: number) => void; signal?: AbortSignal };

/** Raised when the upload was rejected for an expired session. */
class UnauthorizedUploadError extends Error {}

function sendBundleUpload(file: File, options: BundleUploadOptions): Promise<{ taskId: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/project-imports');
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', 'application/zip');
    // Header values must be latin-1; encode so non-ASCII names survive.
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && options.onProgress) {
        options.onProgress(Math.round((event.loaded / event.total) * 100));
      }
    };

    xhr.onload = () => {
      let payload: any = {};
      try { payload = JSON.parse(xhr.responseText); } catch { /* non-JSON error page */ }
      if (xhr.status >= 200 && xhr.status < 300 && payload.taskId) {
        resolve({ taskId: payload.taskId });
      } else if (xhr.status === 401) {
        reject(new UnauthorizedUploadError('Session expired'));
      } else {
        reject(new Error(payload.error || 'Failed to upload project bundle'));
      }
    };
    xhr.onerror = () => reject(new Error('Failed to upload project bundle'));
    xhr.onabort = () => reject(new DOMException('Upload cancelled', 'AbortError'));

    options.signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(file);
  });
}

/**
 * Upload a project bundle. The zip is sent as the raw request body so large
 * archives stream instead of being buffered; XHR is used because fetch gives
 * no upload progress, which also means this bypasses apiFetch's refresh
 * interceptor — so an expired session is refreshed and retried here.
 */
export async function uploadProjectBundle(
  file: File,
  options: BundleUploadOptions = {},
): Promise<{ taskId: string }> {
  try {
    return await sendBundleUpload(file, options);
  } catch (err) {
    if (!(err instanceof UnauthorizedUploadError)) throw err;

    const outcome = await attemptRefresh();
    if (outcome === 'failed') {
      if (!isOnLoginPage()) window.location.href = loginUrlReturningHere();
      throw new Error('Session expired');
    }
    return sendBundleUpload(file, options);
  }
}

/**
 * Import a project bundle that sits on a connected drive. The server downloads
 * it from there, so nothing is uploaded; follow it with fetchProjectImports().
 */
export async function importProjectBundleFromDrive(
  driveConnectionId: string,
  fileId: string,
): Promise<{ taskId: string }> {
  const res = await apiFetch('/api/project-imports/from-drive', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ driveConnectionId, fileId }),
  });
  return handleResponse<{ taskId: string }>(res, 'Failed to import from the drive');
}

export async function fetchProjectImports(
  page: number = 1,
  pageSize: number = 10,
): Promise<{ items: ProjectImportTask[]; total: number; page: number; pages: number }> {
  const url = new URL('/api/project-imports', window.location.origin);
  url.searchParams.set('page', page.toString());
  url.searchParams.set('pageSize', pageSize.toString());
  const res = await apiFetch(url.toString(), { headers: getHeaders(false) });
  return handleResponse<{ items: ProjectImportTask[]; total: number; page: number; pages: number }>(
    res,
    'Failed to list project imports',
  );
}

export async function fetchProjectImport(taskId: string): Promise<ProjectImportTask> {
  const res = await apiFetch(`/api/project-imports/${taskId}`, { headers: getHeaders(false) });
  return handleResponse<ProjectImportTask>(res, 'Failed to fetch import');
}

export async function deleteProjectImport(taskId: string): Promise<void> {
  const res = await apiFetch(`/api/project-imports/${taskId}`, {
    method: 'DELETE',
    headers: getHeaders(),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to delete import');
  }
}

// ========== Releases (drives) ==========

/**
 * Queue a release of a finished export to a connected drive. Returns
 * deliveryTaskId — poll fetchDeliveryStatus() for progress.
 */
export async function uploadExportToDrive(
  taskId: string,
  driveConnectionId?: string,
): Promise<{ deliveryTaskId: string }> {
  const res = await apiFetch(`/api/exports/${taskId}/upload-to-drive`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ driveConnectionId }),
  });
  return handleResponse<{ deliveryTaskId: string }>(res, 'Failed to queue drive release');
}

export interface DeliveryStatus {
  id: string;
  exportTaskId: string;
  destination: 'drive' | 'gumroad';
  productId?: string;
  driveConnectionId?: string;
  driveProvider?: string;
  driveName?: string;
  /** A Gumroad release that adds the export to a product that already existed. */
  attachToExisting?: boolean;
  phase?: string;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  bytesTransferred: number;
  totalBytes?: number;
  externalId?: string;
  externalUrl?: string;
  error?: string;
  createdAt: number;
}

export async function fetchDeliveryStatus(deliveryId: string): Promise<DeliveryStatus> {
  const res = await apiFetch(`/api/deliveries/${deliveryId}`, { headers: getHeaders(false) });
  return handleResponse<DeliveryStatus>(res, 'Failed to get delivery status');
}

export async function fetchActiveDeliveries(): Promise<DeliveryStatus[]> {
  const res = await apiFetch('/api/deliveries', { headers: getHeaders(false) });
  return handleResponse<DeliveryStatus[]>(res, 'Failed to list delivery tasks');
}

// ========== MCP / OAuth Clients ==========

/** What an access token may do: `mcp:tools` for the MCP server, the rest for the external API at /api/open. */
export type AccessScope = 'mcp:tools' | 'library:read' | 'library:write' | 'album:read' | 'album:write';

export const ACCESS_SCOPES: readonly AccessScope[] = ['mcp:tools', 'library:read', 'library:write', 'album:read', 'album:write'];

export interface OAuthClientSummary {
  id: string;
  clientId: string;
  clientName: string | null;
  redirectUris: string[];
  scope: string | null;
  /** Scopes the user's live tokens for this client carry. */
  grantedScopes?: AccessScope[];
  /** When one of those tokens last made a request. */
  lastUsedAt?: number | null;
  activeTokens: number;
  createdAt: number;
  isOwned: boolean;
}

export interface PersonalAccessTokenSummary {
  id: string;
  name: string;
  tokenPrefix: string;
  scope: string;
  scopes: AccessScope[];
  lastUsedAt: number | null;
  expiresAt: number | null;
  expired: boolean;
  createdAt: number;
}

export interface OAuthClientRegistrationResult {
  client_id: string;
  client_id_issued_at: number;
  client_secret?: string;
  client_secret_expires_at: number;
  client_name: string | null;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: 'client_secret_basic' | 'client_secret_post' | 'none';
  scope: string;
}

export async function fetchOAuthClients(): Promise<OAuthClientSummary[]> {
  const res = await apiFetch('/api/oauth/clients', { headers: getHeaders(false) });
  return handleResponse<OAuthClientSummary[]>(res, 'Failed to load OAuth clients');
}

export async function registerOAuthClient(input: {
  clientName?: string;
  redirectUris: string[];
  tokenEndpointAuthMethod?: 'client_secret_basic' | 'client_secret_post' | 'none';
  scope?: string;
}): Promise<OAuthClientRegistrationResult> {
  const res = await apiFetch('/register', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({
      client_name: input.clientName?.trim() || undefined,
      redirect_uris: input.redirectUris,
      token_endpoint_auth_method: input.tokenEndpointAuthMethod ?? 'client_secret_basic',
      scope: input.scope ?? 'mcp:tools',
    }),
  });
  return handleResponse<OAuthClientRegistrationResult>(res, 'Failed to register OAuth client');
}

export async function updateOAuthClientRedirectUris(clientId: string, redirectUris: string[]): Promise<OAuthClientSummary> {
  const res = await apiFetch(`/api/oauth/clients/${encodeURIComponent(clientId)}`, {
    method: 'PATCH',
    headers: getHeaders(),
    body: JSON.stringify({ redirect_uris: redirectUris }),
  });
  return handleResponse<OAuthClientSummary>(res, 'Failed to update OAuth client');
}

export async function revokeOAuthClient(clientId: string): Promise<void> {
  const res = await apiFetch(`/api/oauth/clients/${encodeURIComponent(clientId)}/revoke`, {
    method: 'DELETE',
    headers: getHeaders(false),
  });
  await handleResponse<{ success: boolean }>(res, 'Failed to revoke client');
}

export async function fetchPersonalAccessTokens(): Promise<PersonalAccessTokenSummary[]> {
  const res = await apiFetch('/api/oauth/tokens', { headers: getHeaders(false) });
  return handleResponse<PersonalAccessTokenSummary[]>(res, 'Failed to load tokens');
}

export async function createPersonalAccessToken(name: string, expiresInDays?: number, scopes?: AccessScope[]): Promise<{ token: string; name: string; tokenPrefix: string; scopes: AccessScope[] }> {
  const res = await apiFetch('/api/oauth/tokens', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ name, expiresInDays: expiresInDays ?? null, ...(scopes ? { scopes } : {}) }),
  });
  return handleResponse<{ token: string; name: string; tokenPrefix: string; scopes: AccessScope[] }>(res, 'Failed to create token');
}

export async function revokePersonalAccessToken(id: string): Promise<void> {
  const res = await apiFetch(`/api/oauth/tokens/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: getHeaders(false),
  });
  await handleResponse<{ success: boolean }>(res, 'Failed to revoke token');
}

// ========== Storage ==========

export async function fetchStorageAnalysis(options?: { includeProjects?: boolean }): Promise<StorageAnalysis> {
  const params = new URLSearchParams();
  if (options?.includeProjects === false) params.set('includeProjects', 'false');

  const query = params.toString();
  const res = await apiFetch(`/api/storage/analysis${query ? `?${query}` : ''}`, { headers: getHeaders(false) });
  return handleResponse<StorageAnalysis>(res, 'Failed to analyze storage');
}

// ========== Assistant Chat ==========

export interface AssistantConversation {
  id: string;
  userId: string;
  title: string;
  providerId: string | null;
  modelConfigId: string | null;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
}

export interface AssistantToolCallData {
  id: string;
  name: string;
  arguments: unknown;
  thoughtSignature?: string;
}

export interface AssistantMessage {
  id: string;
  conversationId: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls: AssistantToolCallData[] | null;
  toolCallId: string | null;
  toolName: string | null;
  toolArgsJson: unknown | null;
  toolResultJson: unknown | null;
  status: string | null;
  stopReason: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  errorText: string | null;
  createdAt: number;
}

export type AssistantResourceEntityType = 'library' | 'project' | 'campaign' | 'post';

/** A workspace entity the assistant touched during a conversation. */
export interface AssistantConversationResource {
  id: string;
  conversationId: string;
  entityType: AssistantResourceEntityType;
  entityId: string;
  name: string | null;
  subType: string | null;
  href: string;
  summary: string | null;
  /** The tool behind the most recent mention — shown on the row as the reason. */
  toolName: string | null;
  toolTitle: string | null;
  mentionCount: number;
  lastMentionedAt: number;
  createdAt: number;
}

export interface AssistantPendingConfirmation {
  id: string;
  conversationId: string;
  agentId?: string | null;
  agentName?: string | null;
  messageId: string;
  toolCallId: string;
  toolName: string;
  toolArgsJson: any;
  summary: string | null;
  status: string;
  expiresAt: number;
  createdAt: number;
}

export type AssistantMultiAgentRunStatus =
  | 'running'
  | 'awaiting_confirmation'
  | 'completed'
  | 'stopped'
  | 'failed';

export type AssistantAgentStatus =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'awaiting_confirmation'
  | 'completed'
  | 'failed'
  | 'stopped';

export type AssistantMultiAgentToolScope = 'read' | 'propose' | 'write';

export interface AssistantAgent {
  id: string;
  multiAgentRunId: string;
  name: string;
  role: string;
  brief: string;
  providerId: string | null;
  modelConfigId: string | null;
  toolScope: AssistantMultiAgentToolScope;
  status: AssistantAgentStatus;
  summary: string | null;
  inputTokens: number;
  outputTokens: number;
  createdAt: number;
  updatedAt: number;
}

export interface AssistantMultiAgentBlackboardEntry {
  id: string;
  multiAgentRunId: string;
  conversationId: string;
  key: string;
  title: string | null;
  content: string;
  dataJson: unknown | null;
  authorAgentId: string | null;
  authorName: string;
  createdAt: number;
  updatedAt: number;
}

export interface AssistantMultiAgentRun {
  id: string;
  conversationId: string;
  goal: string;
  status: AssistantMultiAgentRunStatus;
  createdAt: number;
  completedAt: number | null;
  agents: AssistantAgent[];
  blackboardEntries: AssistantMultiAgentBlackboardEntry[];
}

export interface AssistantMultiAgentPresetWorker {
  name: string;
  role: string;
  brief: string;
  toolScope: AssistantMultiAgentToolScope;
  providerId?: string | null;
  modelConfigId?: string | null;
}

export interface AssistantMultiAgentPreset {
  id: string;
  name: string;
  description: string;
  goalTemplate: string;
  workers: AssistantMultiAgentPresetWorker[];
}

export interface AssistantTurnMultiAgentOptions {
  multiAgentMode?: boolean;
  webSearch?: boolean;
  workerProviderId?: string | null;
  workerModelId?: string | null;
}

/** A turn still running server-side, as reported when a conversation loads. */
export interface AssistantActiveTurn {
  kind: 'message' | 'edit' | 'confirm';
  startedAt: number;
  /** Sequence number of the last frame the turn has emitted so far. */
  lastSeq: number;
  lastEvent: AssistantStatusEvent | null;
  /** The user pressed Stop and the turn is winding down. */
  stopping: boolean;
}

export interface AssistantToolMetadata {
  name: string;
  title: string;
  description: string;
  category: 'read' | 'mutate' | 'destructive';
  requiresConfirmation: boolean;
  inputSchema: Record<string, unknown>;
  /** `ui://` MCP App view the chat renders this tool's result with. */
  appResourceUri?: string;
  /** Area the composer's tool picker lists it under. */
  group: AssistantToolGroup;
  /** Always offered to the model: the user cannot turn it off. */
  locked: boolean;
  /** Rough tokens its definition adds to every model call. */
  tokens: number;
  /** Where the tool can be called: the in-app assistant, the MCP server, or both. */
  surfaces: AssistantToolSurface[];
}

export type AssistantToolSurface = 'assistant' | 'mcp';

export type AssistantToolGroup = 'core' | 'account' | 'libraries' | 'projects' | 'generation' | 'campaigns' | 'skills' | 'memory';

export interface AssistantStatusEvent {
  type: string;
  [key: string]: unknown;
}

/** One question the assistant asked through its `ask_user` tool. */
export interface AssistantQuestion {
  question: string;
  header?: string;
  options: { label: string; description?: string }[];
  multiSelect?: boolean;
}

/** The user's answer to one `AssistantQuestion`. */
export interface AssistantQuestionAnswer {
  selected: string[];
  other?: string;
}

export const ASSISTANT_ASK_USER_TOOL = 'ask_user';

export const ASSISTANT_UPDATE_STEPS_TOOL = 'update_steps';

export type AssistantStepStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';

/** One step in the assistant's live multi-step task tracker. */
export interface AssistantStepItem {
  title: string;
  status: AssistantStepStatus;
}

export type AssistantTurnResult =
  | { kind: 'final'; message: AssistantMessage; statusEvents: AssistantStatusEvent[] }
  | { kind: 'awaiting_confirmation'; message: AssistantMessage; confirmation: AssistantPendingConfirmation; statusEvents: AssistantStatusEvent[] }
  | { kind: 'awaiting_input'; message: AssistantMessage; toolCallId: string; questions: AssistantQuestion[]; statusEvents: AssistantStatusEvent[] }
  | { kind: 'error'; error: string; message: AssistantMessage | null; statusEvents: AssistantStatusEvent[] }
  | { kind: 'stopped'; message: AssistantMessage; statusEvents: AssistantStatusEvent[] }
  /** The agent panel's decisions on one or more confirmations were carried out. */
  | {
      kind: 'resolved';
      resolved: Array<{ confirmationId: string; agentId: string | null; status: string; summary?: string }>;
      statusEvents: AssistantStatusEvent[];
    };

export async function fetchAssistantConversations(cursor?: string, limit?: number): Promise<{ conversations: AssistantConversation[] }> {
  const params = new URLSearchParams();
  if (cursor) params.set('cursor', cursor);
  if (limit) params.set('limit', limit.toString());
  const res = await apiFetch(`/api/assistant/conversations?${params.toString()}`, { headers: getHeaders(false) });
  return handleResponse<{ conversations: AssistantConversation[] }>(res, 'Failed to list conversations');
}

export async function searchAssistantConversations(
  query: string,
  page: number = 1,
  pageSize: number = 20,
): Promise<{ items: AssistantConversation[]; total: number; page: number; pages: number }> {
  const params = new URLSearchParams();
  if (query) params.set('q', query);
  params.set('page', page.toString());
  params.set('pageSize', pageSize.toString());
  const res = await apiFetch(`/api/assistant/history?${params.toString()}`, { headers: getHeaders(false) });
  return handleResponse<{ items: AssistantConversation[]; total: number; page: number; pages: number }>(
    res,
    'Failed to search conversations',
  );
}

export async function createAssistantConversation(data: {
  providerId?: string;
  modelConfigId?: string;
  title?: string;
  autoMode?: boolean;
}): Promise<{ conversation: AssistantConversation }> {
  const res = await apiFetch('/api/assistant/conversations', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(data),
  });
  return handleResponse<{ conversation: AssistantConversation }>(res, 'Failed to create conversation');
}

export interface AssistantJobBatch {
  batchId: string;
  projectId: string;
  projectName: string;
  projectType: string;
  status: 'running' | 'completed' | 'partial' | 'failed';
  totalCount: number;
  pending: number;
  processing: number;
  queued: number;
  completed: number;
  failed: number;
  autoResume: boolean;
  resumeHint: string | null;
  notifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
  previewItems: {
    id: string;
    thumbnailUrl: string | null;
    imageUrl: string | null;
    format: string | null;
  }[];
}

export async function fetchAssistantConversation(id: string): Promise<{
  conversation: AssistantConversation;
  messages: AssistantMessage[];
  resources: AssistantConversationResource[];
  /** The confirmation this conversation is waiting on, if any. */
  pendingConfirmation: AssistantPendingConfirmation | null;
  /** All active pending confirmations across Coordinator and workers. */
  pendingConfirmations: AssistantPendingConfirmation[];
  /** Multi-agent runs associated with this conversation (newest first). */
  multiAgentRuns: AssistantMultiAgentRun[];
  /** Shared blackboard entries across multi-agent runs in this conversation. */
  blackboardEntries: AssistantMultiAgentBlackboardEntry[];
  /** Generation batches started inside this conversation (newest first). */
  jobBatches: AssistantJobBatch[];
  /** Set when a turn is still running server-side and can be reattached to. */
  activeTurn: AssistantActiveTurn | null;
}> {
  const res = await apiFetch(`/api/assistant/conversations/${id}`, { headers: getHeaders(false) });
  const data = await handleResponse<{
    conversation: AssistantConversation;
    messages: AssistantMessage[];
    resources?: AssistantConversationResource[];
    pendingConfirmation?: AssistantPendingConfirmation | null;
    pendingConfirmations?: AssistantPendingConfirmation[];
    multiAgentRuns?: AssistantMultiAgentRun[];
    blackboardEntries?: AssistantMultiAgentBlackboardEntry[];
    jobBatches?: AssistantJobBatch[];
    activeTurn?: AssistantActiveTurn | null;
  }>(res, 'Failed to get conversation');
  return {
    ...data,
    resources: data.resources ?? [],
    pendingConfirmation: data.pendingConfirmation ?? null,
    pendingConfirmations: data.pendingConfirmations ?? (data.pendingConfirmation ? [data.pendingConfirmation] : []),
    multiAgentRuns: data.multiAgentRuns ?? [],
    blackboardEntries: data.blackboardEntries ?? [],
    jobBatches: data.jobBatches ?? [],
    activeTurn: data.activeTurn ?? null,
  };
}

export async function fetchAssistantConversationBatches(
  conversationId: string,
): Promise<{ batches: AssistantJobBatch[] }> {
  const res = await apiFetch(`/api/assistant/conversations/${conversationId}/batches`, {
    headers: getHeaders(false),
  });
  return handleResponse<{ batches: AssistantJobBatch[] }>(res, 'Failed to load generation batches');
}

export async function updateAssistantBatchAutoResume(
  batchId: string,
  autoResume: boolean,
): Promise<{ batch: { id: string; conversationId: string | null; autoResume: boolean } }> {
  const res = await apiFetch(`/api/assistant/batches/${batchId}`, {
    method: 'PATCH',
    headers: getHeaders(true),
    body: JSON.stringify({ autoResume }),
  });
  return handleResponse<{ batch: { id: string; conversationId: string | null; autoResume: boolean } }>(
    res,
    'Failed to update generation batch',
  );
}

export async function fetchAssistantConversationResources(
  conversationId: string,
): Promise<{ resources: AssistantConversationResource[] }> {
  const res = await apiFetch(`/api/assistant/conversations/${conversationId}/resources`, {
    headers: getHeaders(false),
  });
  return handleResponse<{ resources: AssistantConversationResource[] }>(res, 'Failed to load conversation resources');
}

export async function deleteAssistantConversationResource(
  conversationId: string,
  resourceId: string,
): Promise<void> {
  const res = await apiFetch(`/api/assistant/conversations/${conversationId}/resources/${resourceId}`, {
    method: 'DELETE',
    headers: getHeaders(false),
  });
  await handleResponse<{ success: boolean }>(res, 'Failed to remove conversation resource');
}

export async function updateAssistantConversation(id: string, updates: {
  title?: string;
  providerId?: string | null;
  modelConfigId?: string | null;
  archived?: boolean;
}): Promise<{ conversation: AssistantConversation }> {
  const res = await apiFetch(`/api/assistant/conversations/${id}`, {
    method: 'PATCH',
    headers: getHeaders(),
    body: JSON.stringify(updates),
  });
  return handleResponse<{ conversation: AssistantConversation }>(res, 'Failed to update conversation');
}

export async function deleteAssistantConversation(id: string): Promise<void> {
  const res = await apiFetch(`/api/assistant/conversations/${id}`, {
    method: 'DELETE',
    headers: getHeaders(),
  });
  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || 'Failed to delete conversation');
  }
}

/**
 * A turn always answers with the NDJSON frame stream, whether or not the caller
 * wants progress events: the frames carry the sequence numbers a reattach needs.
 * A null result means the server had nothing running to report — treat the
 * transcript on disk as the truth.
 */
export async function sendAssistantMessage(
  conversationId: string,
  content: string,
  onStatusEvent?: AssistantTurnStatusHandler,
  signal?: AbortSignal,
  multiAgentOptions?: AssistantTurnMultiAgentOptions,
): Promise<AssistantTurnResult | null> {
  const res = await apiFetch(`/api/assistant/conversations/${conversationId}/messages`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ content, ...(multiAgentOptions ?? {}) }),
    signal,
  });
  return handleAssistantTurnStream(res, onStatusEvent);
}

export async function editAssistantMessage(
  conversationId: string,
  messageId: string,
  content: string,
  onStatusEvent?: AssistantTurnStatusHandler,
  signal?: AbortSignal,
  multiAgentOptions?: AssistantTurnMultiAgentOptions,
): Promise<AssistantTurnResult | null> {
  const res = await apiFetch(`/api/assistant/conversations/${conversationId}/messages/${messageId}/edit`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ content, ...(multiAgentOptions ?? {}) }),
    signal,
  });
  return handleAssistantTurnStream(res, onStatusEvent);
}

export async function confirmAssistantTool(
  conversationId: string,
  confirmationId: string,
  decision: 'confirm' | 'confirm_tool' | 'cancel',
  onStatusEvent?: AssistantTurnStatusHandler,
  signal?: AbortSignal,
  multiAgentOptions?: AssistantTurnMultiAgentOptions,
): Promise<AssistantTurnResult | null> {
  const res = await apiFetch(`/api/assistant/conversations/${conversationId}/confirm`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ confirmationId, decision, ...(multiAgentOptions ?? {}) }),
    signal,
  });
  return handleAssistantTurnStream(res, onStatusEvent);
}

/** Send the answers to the assistant's open questions (or skip them) and resume its turn. */
export async function answerAssistantQuestions(
  conversationId: string,
  toolCallId: string,
  reply: { answers: AssistantQuestionAnswer[] } | { skipped: true },
  onStatusEvent?: AssistantTurnStatusHandler,
  signal?: AbortSignal,
  multiAgentOptions?: AssistantTurnMultiAgentOptions,
): Promise<AssistantTurnResult | null> {
  const res = await apiFetch(`/api/assistant/conversations/${conversationId}/answer`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ toolCallId, ...reply, ...(multiAgentOptions ?? {}) }),
    signal,
  });
  return handleAssistantTurnStream(res, onStatusEvent);
}

/** Decide confirmations from the agent panel; resumed workers run as a turn of the conversation. */
export async function confirmAssistantToolsBatch(
  conversationId: string,
  confirmationIds: string[],
  decision: 'confirm' | 'confirm_tool' | 'cancel',
  onStatusEvent?: AssistantTurnStatusHandler,
  signal?: AbortSignal,
  multiAgentOptions?: AssistantTurnMultiAgentOptions,
): Promise<AssistantTurnResult | null> {
  const res = await apiFetch(`/api/assistant/conversations/${conversationId}/confirm-batch`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ confirmationIds, decision, ...(multiAgentOptions ?? {}) }),
    signal,
  });
  return handleAssistantTurnStream(res, onStatusEvent);
}

export async function fetchAssistantMultiAgentState(conversationId: string): Promise<{
  multiAgentRuns: AssistantMultiAgentRun[];
  blackboardEntries: AssistantMultiAgentBlackboardEntry[];
  pendingConfirmations: AssistantPendingConfirmation[];
}> {
  const res = await apiFetch(`/api/assistant/conversations/${conversationId}/multi-agent`, { headers: getHeaders(false) });
  return handleResponse(res, 'Failed to load multi-agent state');
}

export async function fetchAssistantAgentTranscript(
  conversationId: string,
  agentId: string,
): Promise<{
  agent: AssistantAgent;
  messages: AssistantMessage[];
  pendingConfirmations: AssistantPendingConfirmation[];
}> {
  const res = await apiFetch(
    `/api/assistant/conversations/${conversationId}/multi-agent/agents/${encodeURIComponent(agentId)}/messages`,
    { headers: getHeaders(false) },
  );
  return handleResponse(res, 'Failed to load worker transcript');
}

export async function stopAssistantAgent(
  conversationId: string,
  agentId: string,
): Promise<{ stopping: boolean }> {
  const res = await apiFetch(
    `/api/assistant/conversations/${conversationId}/multi-agent/agents/${encodeURIComponent(agentId)}/stop`,
    { method: 'POST', headers: getHeaders() },
  );
  return handleResponse<{ stopping: boolean }>(res, 'Failed to stop worker');
}

export async function deleteAssistantBlackboardEntry(
  conversationId: string,
  entryId: string,
): Promise<void> {
  const res = await apiFetch(
    `/api/assistant/conversations/${conversationId}/blackboard/${encodeURIComponent(entryId)}`,
    { method: 'DELETE', headers: getHeaders(false) },
  );
  await handleResponse<{ success: boolean }>(res, 'Failed to remove blackboard entry');
}

/**
 * Reattach to a turn already running in a conversation, replaying the frames
 * emitted after `since`. Resolves with the turn's result, or null when nothing
 * is running any more.
 */
export async function streamAssistantTurn(
  conversationId: string,
  since = 0,
  onStatusEvent?: AssistantTurnStatusHandler,
  signal?: AbortSignal,
): Promise<AssistantTurnResult | null> {
  const res = await apiFetch(
    `/api/assistant/conversations/${conversationId}/turn?since=${encodeURIComponent(String(since))}`,
    { headers: getHeaders(false), signal },
  );
  return handleAssistantTurnStream(res, onStatusEvent, since);
}

/**
 * Ask the conversation's running turn to stop. The turn's own stream carries
 * on to a `stopped` result, so keep following it. `stopping` is false when
 * nothing was running.
 */
export async function cancelAssistantTurn(conversationId: string): Promise<{ stopping: boolean }> {
  const res = await apiFetch(`/api/assistant/conversations/${conversationId}/turn/cancel`, {
    method: 'POST',
    headers: getHeaders(),
  });
  return handleResponse<{ stopping: boolean }>(res, 'Failed to stop the assistant');
}

export async function fetchAssistantProviders(): Promise<{ providers: Provider[] }> {
  const res = await apiFetch('/api/assistant/providers', { headers: getHeaders(false) });
  return handleResponse<{ providers: Provider[] }>(res, 'Failed to list assistant providers');
}

/** Where a conversation's next model call spends its context, estimated by category. */
export interface AssistantContextEstimate {
  categories: {
    systemPrompt: number;
    tools: number;
    userMessages: number;
    assistantMessages: number;
    toolResults: number;
    images: number;
  };
  total: number;
  /** Input tokens the model reported for the latest reply, which the estimates are scaled to. */
  reportedInputTokens: number | null;
  calibrated: boolean;
  tools: { name: string; tokens: number }[];
  imageCount: number;
  messageCount: number;
  omittedMessageCount: number;
}

export async function fetchAssistantContextEstimate(conversationId: string): Promise<AssistantContextEstimate> {
  const res = await apiFetch(`/api/assistant/conversations/${encodeURIComponent(conversationId)}/context`, { headers: getHeaders(false) });
  return handleResponse<AssistantContextEstimate>(res, 'Failed to estimate context usage');
}

/** Per-user chat preferences, stored on the server. An empty `enabledProviderIds` means every chat provider. */
export interface AssistantSettings {
  enabledProviderIds: string[];
  lastProviderId: string | null;
  lastModelId: string | null;
  multiAgentEnabled: boolean;
  multiAgentWorkerProviderId: string | null;
  multiAgentWorkerModelId: string | null;
  multiAgentPresets: AssistantMultiAgentPreset[];
  webSearchEnabled: boolean;
  autoModeEnabled: boolean;
  /** Tools the in-app assistant is not offered, from the composer's tool picker. */
  disabledTools: string[];
  /** What the user wants the assistant to follow in every chat. */
  customInstructions: string;
  /** Whether saved memories are sent to the assistant and it can save new ones. */
  memoryEnabled: boolean;
}

/** One lasting fact about the user that the assistant carries across chats. */
export interface AssistantMemory {
  id: string;
  content: string;
  createdAt: number;
  updatedAt: number;
}

export async function fetchAssistantMemories(): Promise<{ items: AssistantMemory[] }> {
  const res = await apiFetch('/api/assistant/memories', { headers: getHeaders(false) });
  return handleResponse<{ items: AssistantMemory[] }>(res, 'Failed to load assistant memories');
}

export async function createAssistantMemory(content: string): Promise<AssistantMemory> {
  const res = await apiFetch('/api/assistant/memories', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ content }),
  });
  return handleResponse<AssistantMemory>(res, 'Failed to create assistant memory');
}

export async function updateAssistantMemory(id: string, content: string): Promise<AssistantMemory> {
  const res = await apiFetch(`/api/assistant/memories/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: getHeaders(),
    body: JSON.stringify({ content }),
  });
  return handleResponse<AssistantMemory>(res, 'Failed to update assistant memory');
}

export async function deleteAssistantMemory(id: string): Promise<void> {
  const res = await apiFetch(`/api/assistant/memories/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: getHeaders(false),
  });
  await handleResponse<{ success: boolean }>(res, 'Failed to delete assistant memory');
}

export async function fetchAssistantSettings(): Promise<AssistantSettings> {
  const res = await apiFetch('/api/assistant/settings', { headers: getHeaders(false) });
  return handleResponse<AssistantSettings>(res, 'Failed to load assistant settings');
}

export async function updateAssistantSettings(patch: Partial<AssistantSettings>): Promise<AssistantSettings> {
  const res = await apiFetch('/api/assistant/settings', {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify(patch),
  });
  return handleResponse<AssistantSettings>(res, 'Failed to save assistant settings');
}

/** A preset prompt inserted from the assistant composer. */
export interface AssistantSkill {
  id: string;
  title: string;
  content: string;
  createdAt: number;
  updatedAt: number;
}

export async function fetchAssistantSkills(page = 1, limit = 25, q?: string): Promise<PaginatedResult<AssistantSkill>> {
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  if (q) params.set('q', q);
  const res = await apiFetch(`/api/assistant/skills?${params}`, { headers: getHeaders(false) });
  return handleResponse<PaginatedResult<AssistantSkill>>(res, 'Failed to load assistant skills');
}

export async function createAssistantSkill(skill: { id?: string; title: string; content: string }): Promise<AssistantSkill> {
  const res = await apiFetch('/api/assistant/skills', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(skill),
  });
  return handleResponse<AssistantSkill>(res, 'Failed to create assistant skill');
}

export async function updateAssistantSkill(id: string, patch: { title?: string; content?: string }): Promise<AssistantSkill> {
  const res = await apiFetch(`/api/assistant/skills/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: getHeaders(),
    body: JSON.stringify(patch),
  });
  return handleResponse<AssistantSkill>(res, 'Failed to update assistant skill');
}

export async function deleteAssistantSkill(id: string): Promise<void> {
  const res = await apiFetch(`/api/assistant/skills/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: getHeaders(false),
  });
  await handleResponse<{ success: boolean }>(res, 'Failed to delete assistant skill');
}

/** The assistant's tools, or with surface "mcp" the tools MCP clients see. */
export async function fetchAssistantTools(surface: AssistantToolSurface = 'assistant'): Promise<{ tools: AssistantToolMetadata[] }> {
  const res = await apiFetch(surface === 'mcp' ? '/api/assistant/tools?surface=mcp' : '/api/assistant/tools', { headers: getHeaders(false) });
  return handleResponse<{ tools: AssistantToolMetadata[] }>(res, 'Failed to list assistant tools');
}

/** An MCP `CallToolResult`, as an MCP App view receives it. */
export interface AssistantAppToolResult {
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
  isError?: boolean;
}

export interface AssistantAppResource {
  uri: string;
  mimeType: string;
  text: string;
  _meta?: { ui?: { csp?: { resourceDomains?: string[] }; prefersBorder?: boolean } };
}

export async function fetchAssistantAppResource(uri: string): Promise<{ resource: AssistantAppResource }> {
  const res = await apiFetch(`/api/assistant/apps/resource?uri=${encodeURIComponent(uri)}`, { headers: getHeaders(false) });
  return handleResponse<{ resource: AssistantAppResource }>(res, 'Failed to load the view');
}

export async function fetchAssistantAppToolResult(
  conversationId: string,
  toolCallId: string,
): Promise<{ toolName: string; arguments: Record<string, unknown>; result: AssistantAppToolResult }> {
  const res = await apiFetch(
    `/api/assistant/conversations/${conversationId}/apps/${encodeURIComponent(toolCallId)}`,
    { headers: getHeaders(false) },
  );
  return handleResponse(res, 'Failed to load the tool result');
}

export async function callAssistantAppTool(
  name: string,
  args: Record<string, unknown>,
): Promise<{ result: AssistantAppToolResult }> {
  const res = await apiFetch('/api/assistant/apps/call-tool', {
    method: 'POST',
    headers: getHeaders(true),
    body: JSON.stringify({ name, arguments: args }),
  });
  return handleResponse<{ result: AssistantAppToolResult }>(res, 'The view could not call the tool');
}

export async function fetchAssistantConversationApprovedTools(
  conversationId: string,
): Promise<{ tools: string[] }> {
  const res = await apiFetch(`/api/assistant/conversations/${conversationId}/approved-tools`, {
    headers: getHeaders(false),
  });
  return handleResponse<{ tools: string[] }>(res, 'Failed to load approved tools');
}

export async function updateAssistantConversationApprovedTools(
  conversationId: string,
  tools: string[],
): Promise<{ tools: string[] }> {
  const res = await apiFetch(`/api/assistant/conversations/${conversationId}/approved-tools`, {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify({ tools }),
  });
  return handleResponse<{ tools: string[] }>(res, 'Failed to update approved tools');
}

export async function fetchAssistantConversationAutoMode(
  conversationId: string,
): Promise<{ enabled: boolean }> {
  const res = await apiFetch(`/api/assistant/conversations/${conversationId}/auto-mode`, {
    headers: getHeaders(false),
  });
  return handleResponse<{ enabled: boolean }>(res, 'Failed to load auto mode');
}

export async function updateAssistantConversationAutoMode(
  conversationId: string,
  enabled: boolean,
): Promise<{ enabled: boolean }> {
  const res = await apiFetch(`/api/assistant/conversations/${conversationId}/auto-mode`, {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify({ enabled }),
  });
  return handleResponse<{ enabled: boolean }>(res, 'Failed to update auto mode');
}

export async function transcribeAssistantAudio(input: {
  providerId: string;
  audioBase64: string;
  mimeType: string;
}): Promise<{ text: string }> {
  const res = await apiFetch('/api/assistant/transcribe-audio', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(input),
  });
  return handleResponse<{ text: string }>(res, 'Failed to transcribe audio');
}

export async function summarizeAssistantConversationTitle(id: string): Promise<{ title: string }> {
  const res = await apiFetch(`/api/assistant/conversations/${id}/summarize`, {
    method: 'POST',
    headers: getHeaders(),
  });
  return handleResponse<{ title: string }>(res, 'Failed to summarize conversation');
}

// ========== Campaigns ==========

export interface CampaignListParams {
  page?: number;
  pageSize?: number;
  q?: string;
  status?: string;
}

export interface CampaignListPage {
  items: any[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export async function fetchCampaignsPage(params: CampaignListParams = {}): Promise<CampaignListPage> {
  const search = new URLSearchParams();
  if (params.page != null) search.set('page', String(params.page));
  if (params.pageSize != null) search.set('pageSize', String(params.pageSize));
  if (params.q) search.set('q', params.q);
  if (params.status) search.set('status', params.status);
  const query = search.toString();
  const res = await apiFetch(`/api/campaigns${query ? `?${query}` : ''}`, { headers: getHeaders() });
  return handleResponse<CampaignListPage>(res, 'Failed to list campaigns');
}

/** Convenience wrapper for callers that only want a single page of campaigns. */
export async function fetchCampaigns(params: CampaignListParams = {}): Promise<any[]> {
  const data = await fetchCampaignsPage(params);
  return data.items ?? [];
}

export async function fetchRecentPosts(limit = 20): Promise<any[]> {
  const params = new URLSearchParams({ limit: limit.toString() });
  const res = await apiFetch(`/api/campaigns/recent-posts?${params.toString()}`, { headers: getHeaders(false) });
  return handleResponse<any[]>(res, 'Failed to fetch recent posts');
}

export interface PostedCountBucket {
  date: string;
  posted: number;
  failed: number;
}

export async function fetchPostedCounts(from: string, to: string, timezoneOffsetMinutes: number): Promise<PostedCountBucket[]> {
  const params = new URLSearchParams({ from, to, timezoneOffsetMinutes: timezoneOffsetMinutes.toString() });
  const res = await apiFetch(`/api/campaigns/posted-counts?${params.toString()}`, { headers: getHeaders(false) });
  return handleResponse<PostedCountBucket[]>(res, 'Failed to fetch posted counts');
}

export async function fetchCampaignHistory(page = 1, pageSize = 25, startDate?: string, endDate?: string, q?: string, timezoneOffsetMinutes?: number): Promise<{ items: any[], total: number, page: number, pageSize: number, totalPages: number }> {
  const params = new URLSearchParams({ page: page.toString(), pageSize: pageSize.toString() });
  if (startDate) params.set('startDate', startDate);
  if (endDate) params.set('endDate', endDate);
  if (q) params.set('q', q);
  // Date bounds are picked in the user's local calendar, so the server needs the
  // offset to turn them into the right instants.
  if (timezoneOffsetMinutes != null) params.set('timezoneOffsetMinutes', timezoneOffsetMinutes.toString());
  const res = await apiFetch(`/api/campaigns/history?${params.toString()}`, { headers: getHeaders(false) });
  return handleResponse<any>(res, 'Failed to fetch campaign history');
}

export async function createCampaign(data: { name: string; description?: string; socialAccountIds?: string[]; agentBlocked?: boolean }): Promise<any> {
  const res = await apiFetch('/api/campaigns', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(data),
  });
  return handleResponse<any>(res, 'Failed to create campaign');
}

export async function fetchCampaign(id: string, includePosts = true): Promise<any> {
  const params = includePosts ? '' : '?includePosts=false';
  const res = await apiFetch(`/api/campaigns/${id}${params}`, { headers: getHeaders() });
  return handleResponse<any>(res, 'Failed to get campaign');
}

export async function fetchCampaignPosts(
  campaignId: string,
  params: { page?: number; pageSize?: number; q?: string; status?: string; sort?: string } = {},
): Promise<{
  items: any[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  statusCounts?: Record<string, number>;
  summary?: {
    mediaSize: number;
    mediaCount: number;
    scheduledStart: string | null;
    scheduledEnd: string | null;
  };
}> {
  const search = new URLSearchParams();
  search.set('page', String(params.page || 1));
  search.set('pageSize', String(params.pageSize || 50));
  if (params.q) search.set('q', params.q);
  if (params.status && params.status !== 'all') search.set('status', params.status);
  if (params.sort) search.set('sort', params.sort);
  const res = await apiFetch(`/api/campaigns/${campaignId}/posts?${search.toString()}`, { headers: getHeaders(false) });
  return handleResponse<any>(res, 'Failed to fetch campaign posts');
}

export async function fetchCampaignPostIds(
  campaignId: string,
  params: { q?: string; status?: string; sort?: string } = {},
): Promise<{ ids: string[]; total: number }> {
  const search = new URLSearchParams();
  if (params.q) search.set('q', params.q);
  if (params.status && params.status !== 'all') search.set('status', params.status);
  if (params.sort) search.set('sort', params.sort);
  const res = await apiFetch(`/api/campaigns/${campaignId}/posts/ids?${search.toString()}`, { headers: getHeaders(false) });
  return handleResponse<any>(res, 'Failed to fetch campaign post ids');
}

export async function updateCampaign(id: string, data: { name?: string; description?: string | null; socialAccountIds?: string[]; status?: string; agentBlocked?: boolean }): Promise<any> {
  const res = await apiFetch(`/api/campaigns/${id}`, {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify(data),
  });
  return handleResponse<any>(res, 'Failed to update campaign');
}

export async function deleteCampaign(id: string): Promise<void> {
  const res = await apiFetch(`/api/campaigns/${id}`, {
    method: 'DELETE',
    headers: getHeaders(),
  });
  return handleResponse<void>(res, 'Failed to delete campaign');
}

export async function createPost(data: { campaignId: string; textContent?: string; aiGenerated?: boolean; tags?: string[]; scheduledAt?: string | null; status?: string }): Promise<any> {
  const res = await apiFetch('/api/posts', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(data),
  });
  return handleResponse<any>(res, 'Failed to create post');
}

export async function fetchPost(id: string): Promise<any> {
  const res = await apiFetch(`/api/posts/${id}`, { headers: getHeaders() });
  return handleResponse<any>(res, 'Failed to get post');
}

export async function updatePost(id: string, data: { textContent?: string; aiGenerated?: boolean; tags?: string[]; scheduledAt?: string | null; status?: string }): Promise<any> {
  const res = await apiFetch(`/api/posts/${id}`, {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify(data),
  });
  return handleResponse<any>(res, 'Failed to update post');
}

export async function deletePost(id: string): Promise<void> {
  const res = await apiFetch(`/api/posts/${id}`, {
    method: 'DELETE',
    headers: getHeaders(),
  });
  return handleResponse<void>(res, 'Failed to delete post');
}

export async function addPostMedia(postId: string, data: { sourceUrl: string; type: string; mimeType?: string }): Promise<any> {
  const res = await apiFetch(`/api/posts/${postId}/media`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(data),
  });
  return handleResponse<any>(res, 'Failed to add media');
}

export type CampaignMediaImportSource =
  | { kind: 'library'; libraryId: string; itemId: string }
  | { kind: 'album'; projectId: string; itemId: string };

export type PostWatermarkPosition =
  | 'top'
  | 'bottom'
  | 'left'
  | 'right'
  | 'center'
  | 'top_left'
  | 'top_right'
  | 'bottom_left'
  | 'bottom_right';

export interface PostWatermarkSettings {
  id?: string;
  userId?: string;
  enabled: boolean;
  text: string;
  position: PostWatermarkPosition;
  padding: number;
  fontSize: number;
  opacity: number;
  color: string;
}

export async function fetchPostWatermarkSettings(): Promise<PostWatermarkSettings> {
  const res = await apiFetch('/api/posts/watermark-settings', { headers: getHeaders(false) });
  return handleResponse<PostWatermarkSettings>(res, 'Failed to fetch watermark settings');
}

export async function updatePostWatermarkSettings(settings: Partial<PostWatermarkSettings>): Promise<PostWatermarkSettings> {
  const res = await apiFetch('/api/posts/watermark-settings', {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify(settings),
  });
  return handleResponse<PostWatermarkSettings>(res, 'Failed to update watermark settings');
}

export async function fetchAutoTagSettings(): Promise<AutoTagSettings> {
  const res = await apiFetch('/api/settings/auto-tag', { headers: getHeaders(false) });
  return handleResponse<AutoTagSettings>(res, 'Failed to load auto-tagging settings');
}

export async function updateAutoTagSettings(settings: AutoTagSettings): Promise<AutoTagSettings> {
  const res = await apiFetch('/api/settings/auto-tag', {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify(settings),
  });
  return handleResponse<AutoTagSettings>(res, 'Failed to save auto-tagging settings');
}

function autoTagPath(scope: AutoTagScope) {
  return scope.kind === 'album'
    ? `/api/projects/${encodeURIComponent(scope.projectId)}/album/auto-tag`
    : `/api/libraries/${encodeURIComponent(scope.libraryId)}/auto-tag`;
}

export interface AutoTagRunRequest {
  /** Leave items that already carry tags alone. */
  onlyUntagged?: boolean;
  /** UI language code; tags are written in it. */
  language?: string;
  itemIds?: string[];
  /** Album: every item the current filters select. */
  allAlbumItems?: boolean;
  aspectRatios?: string[];
  filterTags?: string[];
  tagMatch?: 'all' | 'any';
  q?: string;
  /** Library: every item its current search and tag filter select. */
  all?: boolean;
}

export async function startAutoTag(scope: AutoTagScope, request: AutoTagRunRequest): Promise<{ queued: number; skipped: number; status: AutoTagRunStatus }> {
  const res = await apiFetch(autoTagPath(scope), {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(request),
  });
  return handleResponse(res, 'Failed to start auto-tagging');
}

export async function fetchAutoTagStatus(scope: AutoTagScope): Promise<AutoTagRunStatus> {
  const res = await apiFetch(autoTagPath(scope), { headers: getHeaders(false) });
  return handleResponse<AutoTagRunStatus>(res, 'Failed to load auto-tagging progress');
}

export async function retryAutoTag(scope: AutoTagScope, language: string): Promise<AutoTagRunStatus> {
  const res = await apiFetch(`${autoTagPath(scope)}/retry`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ language }),
  });
  return handleResponse<AutoTagRunStatus>(res, 'Failed to retry auto-tagging');
}

export async function cancelAutoTag(scope: AutoTagScope): Promise<AutoTagRunStatus> {
  const res = await apiFetch(`${autoTagPath(scope)}/cancel`, { method: 'POST', headers: getHeaders() });
  return handleResponse<AutoTagRunStatus>(res, 'Failed to stop auto-tagging');
}

/** An album or library image to watermark on its own. */
export type QuickWatermarkTarget = CampaignMediaImportSource;

export interface QuickWatermarkSource {
  /** Name of the project or library the image belongs to. */
  containerName: string;
  filename: string;
  /** Name the watermarked JPEG downloads under. */
  downloadName: string;
  rawUrl?: string;
  optimizedUrl?: string;
  size?: number;
  optimizedSize?: number;
}

function quickWatermarkPath(target: QuickWatermarkTarget): string {
  return target.kind === 'album'
    ? `/api/projects/${encodeURIComponent(target.projectId)}/album/${encodeURIComponent(target.itemId)}/watermark`
    : `/api/libraries/${encodeURIComponent(target.libraryId)}/items/${encodeURIComponent(target.itemId)}/watermark`;
}

export async function fetchQuickWatermarkSource(target: QuickWatermarkTarget): Promise<QuickWatermarkSource> {
  const res = await apiFetch(quickWatermarkPath(target), { headers: getHeaders(false) });
  return handleResponse<QuickWatermarkSource>(res, 'Failed to load image');
}

/**
 * Render a watermarked copy of one image. The server returns the JPEG
 * directly and keeps nothing, so each call renders it afresh.
 */
export async function renderQuickWatermark(
  target: QuickWatermarkTarget,
  watermarkSettings: PostWatermarkSettings,
  version: AlbumExportVersion,
): Promise<Blob> {
  const res = await apiFetch(quickWatermarkPath(target), {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ watermarkSettings, version }),
  });
  if (!res.ok) return handleResponse<never>(res, 'Failed to watermark image');
  return res.blob();
}

export async function importCampaignMediaPosts(
  campaignId: string,
  sources: CampaignMediaImportSource[],
  watermarkSettings?: PostWatermarkSettings,
): Promise<{ created: Array<{ postId: string; mediaId: string }>; count: number }> {
  const res = await apiFetch(`/api/campaigns/${campaignId}/posts/import-media`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ sources, ...(watermarkSettings ? { watermarkSettings } : {}) }),
  });
  return handleResponse<{ created: Array<{ postId: string; mediaId: string }>; count: number }>(res, 'Failed to import media posts');
}

export async function uploadCampaignMediaPosts(
  campaignId: string,
  files: Array<{ base64: string; name?: string }>,
  watermarkSettings?: PostWatermarkSettings,
): Promise<{ created: Array<{ postId: string; mediaId: string }>; count: number }> {
  const res = await apiFetch(`/api/campaigns/${campaignId}/posts/upload-media`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ files, ...(watermarkSettings ? { watermarkSettings } : {}) }),
  });
  return handleResponse<{ created: Array<{ postId: string; mediaId: string }>; count: number }>(res, 'Failed to upload media posts');
}

export type BatchCreateMediaItemInput =
  | { kind: 'upload'; itemId: string; label?: string; base64: string; content?: string }
  | { kind: 'import'; itemId: string; label?: string; source: CampaignMediaImportSource; content?: string };

export interface BatchCreateMediaResult {
  batchId: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  total: number;
  completed: number;
  results: Array<{
    itemId: string;
    label: string;
    status: 'queued' | 'running' | 'completed' | 'failed';
    ok: boolean;
    postId?: string;
    mediaId?: string;
    error?: string;
  }>;
  error?: string;
  createdAt?: number;
  updatedAt?: number;
}

export async function batchCreateCampaignMediaPosts(
  campaignId: string,
  items: BatchCreateMediaItemInput[],
  watermarkSettings?: PostWatermarkSettings,
): Promise<BatchCreateMediaResult> {
  const res = await apiFetch(`/api/campaigns/${campaignId}/posts/batch-create`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ items, ...(watermarkSettings ? { watermarkSettings } : {}) }),
  });
  return handleResponse<BatchCreateMediaResult>(res, 'Failed to queue batch media creation');
}

export async function fetchBatchCreateCampaignMediaStatus(
  campaignId: string,
  batchId: string,
): Promise<BatchCreateMediaResult> {
  const res = await apiFetch(`/api/campaigns/${campaignId}/posts/batch-create/${batchId}`, {
    headers: getHeaders(false),
  });
  return handleResponse<BatchCreateMediaResult>(res, 'Failed to fetch batch media creation status');
}

export async function removePostMedia(mediaId: string): Promise<void> {
  const res = await apiFetch(`/api/posts/media/${mediaId}`, {
    method: 'DELETE',
    headers: getHeaders(),
  });
  return handleResponse<void>(res, 'Failed to remove media');
}

export async function reorderPostMedia(postId: string, mediaIds: string[]): Promise<{ media: any[] }> {
  const res = await apiFetch(`/api/posts/${postId}/media/reorder`, {
    method: 'PUT',
    headers: getHeaders(),
    body: JSON.stringify({ mediaIds }),
  });
  return handleResponse<{ media: any[] }>(res, 'Failed to reorder media');
}

export interface BatchScheduleItem {
  postId: string;
  scheduledAt: string; // ISO
}

export interface BatchOpResult {
  updated: number;
  skipped: Array<{ postId: string; reason: string }>;
}

export async function batchSchedulePosts(items: BatchScheduleItem[]): Promise<BatchOpResult> {
  const res = await apiFetch('/api/posts/batch-schedule', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ items }),
  });
  return handleResponse<BatchOpResult>(res, 'Failed to batch-schedule posts');
}

export async function batchUnschedulePosts(postIds: string[]): Promise<BatchOpResult> {
  const res = await apiFetch('/api/posts/batch-unschedule', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ postIds }),
  });
  return handleResponse<BatchOpResult>(res, 'Failed to batch-unschedule posts');
}

export async function batchSetPostText(postIds: string[], textContent: string): Promise<BatchOpResult> {
  const res = await apiFetch('/api/posts/batch-set-text', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ postIds, textContent }),
  });
  return handleResponse<BatchOpResult>(res, 'Failed to set post text');
}

export async function sendPostNow(postId: string): Promise<any> {
  const res = await apiFetch(`/api/posts/${postId}/send`, {
    method: 'POST',
    headers: getHeaders(),
  });
  // 422 = publish attempted but failed — return the body so the caller can show the real error
  if (res.status === 422) {
    return res.json();
  }
  return handleResponse<any>(res, 'Failed to send post');
}

export interface BatchGenerateTextResult {
  batchId: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  total: number;
  completed: number;
  results: Array<{ postId: string; status: 'queued' | 'running' | 'completed' | 'failed'; ok: boolean; text?: string; error?: string }>;
  error?: string;
  createdAt?: number;
  updatedAt?: number;
}

export async function batchGeneratePostText(input: {
  postIds: string[];
  promptText: string;
  includeImages?: boolean;
  providerId: string;
  modelId: string;
}): Promise<BatchGenerateTextResult> {
  const res = await apiFetch('/api/posts/batch-generate-text', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(input),
  });
  return handleResponse<BatchGenerateTextResult>(res, 'Failed to queue batch text generation');
}

export async function fetchBatchGeneratePostTextStatus(batchId: string): Promise<BatchGenerateTextResult> {
  const res = await apiFetch(`/api/posts/batch-generate-text/${batchId}`, {
    headers: getHeaders(false),
  });
  return handleResponse<BatchGenerateTextResult>(res, 'Failed to fetch batch text generation status');
}

// ========== Social Integrations ==========

export async function fetchSocialAccounts(): Promise<any[]> {
  const res = await apiFetch('/api/social/accounts', { headers: getHeaders() });
  return handleResponse<any[]>(res, 'Failed to get social accounts');
}

export async function fetchScheduledPosts(page = 1, pageSize = 25, q?: string, sortBy = 'scheduledAt', sortOrder = 'asc'): Promise<{ items: any[], total: number, page: number, pageSize: number, totalPages: number }> {
  const params = new URLSearchParams({ page: page.toString(), pageSize: pageSize.toString(), sortBy, sortOrder });
  if (q) params.set('q', q);
  const res = await apiFetch(`/api/posts/scheduled?${params.toString()}`, { headers: getHeaders(false) });
  return handleResponse<any>(res, 'Failed to fetch scheduled posts');
}

export async function fetchScheduledPostCounts(from: string, to: string, timezoneOffsetMinutes: number): Promise<any[]> {
  const params = new URLSearchParams({ from, to, timezoneOffsetMinutes: timezoneOffsetMinutes.toString() });
  const res = await apiFetch(`/api/posts/scheduled-counts?${params.toString()}`, { headers: getHeaders(false) });
  return handleResponse<any[]>(res, 'Failed to fetch scheduled counts');
}

export async function disconnectSocialAccount(platform: string, id: string): Promise<void> {
  const res = await apiFetch(`/api/social/${platform}/${id}`, {
    method: 'DELETE',
    headers: getHeaders(),
  });
  return handleResponse<void>(res, 'Failed to disconnect social account');
}

const pendingRefreshes = new Map<string, Promise<{ success: boolean, avatarUrl?: string, profileName?: string }>>();

export function refreshSocialAccountProfile(platform: string, id: string): Promise<{ success: boolean, avatarUrl?: string, profileName?: string }> {
  const key = `${platform}:${id}`;
  if (pendingRefreshes.has(key)) {
    return pendingRefreshes.get(key)!;
  }

  const promise = (async () => {
    try {
      const res = await apiFetch(`/api/social/${platform}/${id}/refresh-profile`, {
        method: 'POST',
        headers: getHeaders(),
      });
      return await handleResponse<{ success: boolean, avatarUrl?: string, profileName?: string }>(res, 'Failed to refresh social profile');
    } finally {
      // Keep the promise in cache for a short duration (e.g. 10 seconds) to prevent immediate retries if it fails
      setTimeout(() => pendingRefreshes.delete(key), 10000);
    }
  })();

  pendingRefreshes.set(key, promise);
  return promise;
}

// ========== Releases (connections) ==========

/** Kinds of place a finished export can be released to. */
export type ReleaseConnectionKind = 'store' | 'drive';

export interface ReleaseConnection {
  id: string;
  kind: ReleaseConnectionKind;
  /** Provider id: "gumroad" | "google-drive" | "onedrive". */
  platform: string;
  accountId: string;
  displayName: string | null;
  email: string | null;
  avatarUrl: string | null;
  folderId: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReleaseProvider {
  id: string;
  kind: ReleaseConnectionKind;
  label: string;
  /** False when this server is missing the provider's credentials. */
  configured: boolean;
}

export async function fetchReleaseConnections(): Promise<{
  connections: ReleaseConnection[];
  providers: ReleaseProvider[];
}> {
  const res = await apiFetch('/api/releases/connections', { headers: getHeaders(false) });
  return handleResponse<{ connections: ReleaseConnection[]; providers: ReleaseProvider[] }>(
    res,
    'Failed to load release connections',
  );
}

/** A folder to open, or a zip archive, on a connected drive. */
export interface DriveEntry {
  id: string;
  name: string;
  kind: 'folder' | 'file';
  size?: number;
  modifiedAt?: string;
}

/** Zip archives on a connected drive, and its folders where the provider lets the app see them. */
export async function fetchDriveFiles(
  connectionId: string,
  options: { folderId?: string; cursor?: string } = {},
): Promise<{ entries: DriveEntry[]; nextCursor: string | null }> {
  const url = new URL(`/api/releases/drives/${connectionId}/files`, window.location.origin);
  if (options.folderId) url.searchParams.set('folderId', options.folderId);
  if (options.cursor) url.searchParams.set('cursor', options.cursor);
  const res = await apiFetch(url.toString(), { headers: getHeaders(false) });
  return handleResponse<{ entries: DriveEntry[]; nextCursor: string | null }>(res, 'Failed to list the drive');
}

export async function disconnectDrive(id: string): Promise<void> {
  const res = await apiFetch(`/api/releases/drives/${id}`, {
    method: 'DELETE',
    headers: getHeaders(),
  });
  return handleResponse<void>(res, 'Failed to disconnect drive');
}

// ========== Store Integrations ==========

export interface ConnectedStore {
  id: string;
  platform: string;
  accountId: string;
  profileName?: string | null;
  email?: string | null;
  avatarUrl?: string | null;
  status: string;
  expiresAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export async function fetchStores(): Promise<ConnectedStore[]> {
  const res = await apiFetch('/api/stores', { headers: getHeaders() });
  return handleResponse<ConnectedStore[]>(res, 'Failed to load stores');
}

export async function disconnectStore(platform: string, id: string): Promise<void> {
  const res = await apiFetch(`/api/stores/${platform}/${id}`, {
    method: 'DELETE',
    headers: getHeaders(),
  });
  return handleResponse<void>(res, 'Failed to disconnect store');
}

/** One attempt to release an export — to a storefront or to a drive. */
export interface ReleaseHistoryItem {
  id: string;
  userId: string;
  storeId: string | null;
  driveConnectionId: string | null;
  productId: string | null;
  exportTaskId: string | null;
  platform: string;
  title: string | null;
  status: 'success' | 'failed';
  externalId: string | null;
  targetUrl: string | null;
  error: string | null;
  createdAt: string;
  store?: { id: string; platform: string; profileName: string | null; accountId: string } | null;
  driveConnection?: {
    id: string;
    provider: string;
    displayName: string | null;
    email: string | null;
    accountId: string;
  } | null;
  product?: { id: string; title: string; gumroadShortUrl: string | null } | null;
}

export async function fetchReleaseHistory(
  page: number = 1,
  pageSize: number = 20,
  options: { exportTaskId?: string } = {},
): Promise<{ items: ReleaseHistoryItem[]; total: number; page: number; pages: number }> {
  const url = new URL('/api/store-uploads', window.location.origin);
  url.searchParams.set('page', page.toString());
  url.searchParams.set('pageSize', pageSize.toString());
  if (options.exportTaskId) url.searchParams.set('exportTaskId', options.exportTaskId);
  const res = await apiFetch(url.toString(), { headers: getHeaders(false) });
  return handleResponse<{ items: ReleaseHistoryItem[]; total: number; page: number; pages: number }>(
    res,
    'Failed to load release history',
  );
}

// ========== Products (publish to store) ==========

export interface ProductCoverItem {
  albumItemId: string;
  useRaw?: boolean;
  watermarkSettings?: PostWatermarkSettings;
}

export interface ProductSummary {
  id: string;
  storeId: string;
  exportTaskId?: string | null;
  title: string;
  priceCents: number;
  currency: string;
  status: 'draft' | 'publishing' | 'published' | 'failed';
  gumroadProductId?: string | null;
  gumroadShortUrl?: string | null;
  errorMsg?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateProductInput {
  storeId: string;
  exportTaskId: string;
  title: string;
  priceCents: number;
  currency?: string;
  description?: string | null;
  taxonomyId?: string | null;
  tags?: string[];
  coverItems?: ProductCoverItem[];
  coverWatermarkSettings?: PostWatermarkSettings | null;
  publishImmediately?: boolean;
}

export async function fetchProducts(): Promise<ProductSummary[]> {
  const res = await apiFetch('/api/products', { headers: getHeaders() });
  return handleResponse<ProductSummary[]>(res, 'Failed to load products');
}

export async function createProduct(input: CreateProductInput): Promise<{ product: ProductSummary; deliveryTaskId?: string }> {
  const res = await apiFetch('/api/products', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(input),
  });
  return handleResponse<{ product: ProductSummary; deliveryTaskId?: string }>(res, 'Failed to create product');
}

/** A product already on a connected Gumroad store. */
export interface StoreProductListing {
  id: string;
  name: string;
  priceCents: number;
  currency: string;
  formattedPrice: string | null;
  published: boolean;
  shortUrl: string | null;
  thumbnailUrl: string | null;
}

/** One page of a store's products; pass `nextPageKey` back for the next page. */
export async function fetchStoreProducts(
  storeId: string,
  pageKey?: string | null,
): Promise<{ products: StoreProductListing[]; nextPageKey: string | null }> {
  const url = new URL(`/api/stores/${encodeURIComponent(storeId)}/products`, window.location.origin);
  if (pageKey) url.searchParams.set('pageKey', pageKey);
  const res = await apiFetch(url.toString(), { headers: getHeaders() });
  return handleResponse<{ products: StoreProductListing[]; nextPageKey: string | null }>(res, 'Failed to load store products');
}

/** Queue an upload that adds the export to a product that already exists on the store. */
export async function addExportToProduct(input: {
  storeId: string;
  exportTaskId: string;
  gumroadProductId: string;
}): Promise<{ product: ProductSummary; deliveryTaskId?: string }> {
  const res = await apiFetch('/api/products', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(input),
  });
  return handleResponse<{ product: ProductSummary; deliveryTaskId?: string }>(res, 'Failed to add export to product');
}

export async function publishProduct(productId: string): Promise<{ deliveryTaskId: string }> {
  const res = await apiFetch(`/api/products/${productId}/publish`, {
    method: 'POST',
    headers: getHeaders(),
  });
  return handleResponse<{ deliveryTaskId: string }>(res, 'Failed to publish product');
}

// ─── Media sharing (TV mode, WebDAV, DLNA) ───────────────────────────────────

export type MediaDeviceKind = 'tv' | 'webdav' | 'dlna';

export interface MediaDeviceSummary {
  id: string;
  name: string;
  kind: MediaDeviceKind;
  tokenPrefix: string | null;
  /** Projects the device may read; null means every active project. */
  projectIds: string[] | null;
  lastUsedAt: number | null;
  lastSeenIp: string | null;
  createdAt: number;
}

export interface DlnaStatus {
  enabled: boolean;
  running: boolean;
  error?: string | null;
  addresses: string[];
}

export async function fetchMediaDevices(): Promise<{ devices: MediaDeviceSummary[]; dlna: DlnaStatus }> {
  const res = await apiFetch('/api/media-devices', { headers: getHeaders(false) });
  return handleResponse(res, 'Failed to load devices');
}

export async function createMediaDevice(
  kind: 'webdav' | 'dlna',
  name: string,
  projectIds: string[] | null,
): Promise<{ device: MediaDeviceSummary; token?: string }> {
  const res = await apiFetch('/api/media-devices', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ kind, name, projectIds }),
  });
  return handleResponse(res, 'Failed to add device');
}

export async function updateMediaDevice(
  id: string,
  patch: { name?: string; projectIds?: string[] | null },
): Promise<{ device: MediaDeviceSummary }> {
  const res = await apiFetch(`/api/media-devices/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: getHeaders(),
    body: JSON.stringify(patch),
  });
  return handleResponse(res, 'Failed to update device');
}

export async function deleteMediaDevice(id: string): Promise<void> {
  const res = await apiFetch(`/api/media-devices/${encodeURIComponent(id)}`, { method: 'DELETE', headers: getHeaders(false) });
  await handleResponse(res, 'Failed to remove device');
}

export interface MediaPairingInfo {
  userCode: string;
  suggestedName: string;
  userAgent: string | null;
  expiresAt: number;
}

export async function fetchMediaPairing(code: string): Promise<MediaPairingInfo> {
  const res = await apiFetch(`/api/media-pairings/${encodeURIComponent(code)}`, { headers: getHeaders(false) });
  return handleResponse(res, 'This code is invalid or has expired');
}

export async function approveMediaPairing(code: string, name: string, projectIds: string[] | null): Promise<void> {
  const res = await apiFetch(`/api/media-pairings/${encodeURIComponent(code)}/approve`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ name, projectIds }),
  });
  await handleResponse(res, 'Failed to link the TV');
}

export async function denyMediaPairing(code: string): Promise<void> {
  const res = await apiFetch(`/api/media-pairings/${encodeURIComponent(code)}/deny`, { method: 'POST', headers: getHeaders() });
  await handleResponse(res, 'Failed to decline');
}

// ─── Ultra HDR Studio API ───

export interface UltraHdrStudioItem {
  albumItemId: string;
  prompt?: string;
  aspectRatio?: string;
  format?: string;
  rawPurgedAt?: number;
  createdAt: number;
  thumbnailUrl?: string;
  optimizedUrl?: string;
  imageUrl?: string;
  hdr: import('./types').AlbumItemHdrInfo | null;
}

export interface UltraHdrStudioResponse {
  project: {
    id: string;
    name: string;
    type: string;
    hdrEnabled: boolean;
    hdrDefaultParams: import('./types').UltraHdrParams;
  };
  summary: {
    total: number;
    ready: number;
    pending: number;
    processing: number;
    stale: number;
    failed: number;
    unset: number;
  };
  concurrency: number;
  items: UltraHdrStudioItem[];
}

export interface UltraHdrQueueMonitorItem {
  id: string;
  albumItemId: string;
  projectId: string;
  projectName: string;
  status: string;
  preset: string | null;
  stops: number;
  knee: number;
  curve: number;
  sat: number;
  gainMapQuality: number;
  gainMapScale: number;
  thumbnailUrl?: string;
  error?: string;
  updatedAt: number;
}

export interface UltraHdrQueueStatusResponse {
  pending: number;
  processing: number;
  failed: number;
  concurrency: number;
  items: UltraHdrQueueMonitorItem[];
}

export async function getProjectUltraHdr(projectId: string): Promise<UltraHdrStudioResponse> {
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/hdr`, {
    headers: getHeaders(false),
  });
  return handleResponse<UltraHdrStudioResponse>(res, 'Failed to load Ultra HDR studio');
}

export interface UltraHdrStudioStatus {
  /** Album images in the project, HDR or not. */
  total: number;
  items: Array<{ albumItemId: string; status: string; updatedAt: number }>;
}

/** Each image's HDR status, with nothing signed: cheap enough to poll. */
export async function getProjectUltraHdrStatus(projectId: string): Promise<UltraHdrStudioStatus> {
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/hdr/status`, {
    headers: getHeaders(false),
  });
  return handleResponse<UltraHdrStudioStatus>(res, 'Failed to load Ultra HDR status');
}

/** Full studio entries for the given images. */
export async function getProjectUltraHdrItems(projectId: string, albumItemIds: string[]): Promise<UltraHdrStudioItem[]> {
  const query = new URLSearchParams({ ids: albumItemIds.join(',') });
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/hdr/items?${query}`, {
    headers: getHeaders(false),
  });
  const body = await handleResponse<{ items: UltraHdrStudioItem[] }>(res, 'Failed to load Ultra HDR items');
  return body.items;
}

export async function updateProjectUltraHdrSettings(
  projectId: string,
  payload: { hdrEnabled?: boolean; hdrDefaultParams?: Partial<import('./types').UltraHdrParams> },
): Promise<{ hdrEnabled: boolean; hdrDefaultParams: import('./types').UltraHdrParams }> {
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/hdr/settings`, {
    method: 'PATCH',
    headers: getHeaders(),
    body: JSON.stringify(payload),
  });
  return handleResponse(res, 'Failed to update Ultra HDR settings');
}

/** The image's settings changed elsewhere since the page loaded them; nothing was saved. */
export class UltraHdrSettingsConflictError extends Error {}

export async function updateUltraHdrItemParams(
  projectId: string,
  albumItemId: string,
  payload: Partial<import('./types').UltraHdrParams> & {
    enqueue?: boolean;
    /** The settings this change starts from; the save is refused when the image's differ now. */
    ifParamsHash?: string | null;
  },
): Promise<import('./types').AlbumItemHdrInfo> {
  const res = await apiFetch(
    `/api/projects/${encodeURIComponent(projectId)}/hdr/items/${encodeURIComponent(albumItemId)}`,
    {
      method: 'PATCH',
      headers: getHeaders(),
      body: JSON.stringify(payload),
    },
  );
  if (res.status === 409) {
    const data = await res.json().catch(() => ({}));
    throw new UltraHdrSettingsConflictError(data.error || 'These Ultra HDR settings were changed elsewhere.');
  }
  return handleResponse(res, 'Failed to save Ultra HDR parameters');
}

export async function batchUpdateUltraHdrParams(
  projectId: string,
  payload: {
    albumItemIds?: string[];
    params: Partial<import('./types').UltraHdrParams>;
    enqueue?: boolean;
  },
): Promise<{ updated: number; enqueued: boolean }> {
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/hdr/batch-params`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(payload),
  });
  return handleResponse(res, 'Failed to batch update Ultra HDR parameters');
}

export async function clearUltraHdrItems(
  projectId: string,
  albumItemIds: string[],
): Promise<{ deleted: number }> {
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/hdr/items`, {
    method: 'DELETE',
    headers: getHeaders(),
    body: JSON.stringify({ albumItemIds }),
  });
  return handleResponse(res, 'Failed to clear Ultra HDR data');
}

export async function previewUltraHdrItem(
  projectId: string,
  albumItemId: string,
  params: Partial<import('./types').UltraHdrParams>,
  signal?: AbortSignal,
): Promise<{
  params: import('./types').UltraHdrParams;
  metadata: import('./types').UltraHdrGainMapMetadata;
  gainMapBase64: string;
}> {
  const res = await apiFetch(
    `/api/projects/${encodeURIComponent(projectId)}/hdr/items/${encodeURIComponent(albumItemId)}/preview`,
    {
      method: 'POST',
      headers: getHeaders(),
      body: JSON.stringify(params),
      signal,
    },
  );
  return handleResponse(res, 'Failed to generate Ultra HDR preview');
}

export async function previewUltraHdrQuad(
  projectId: string,
  albumItemId: string,
  variants: Partial<import('./types').UltraHdrParams>[],
  signal?: AbortSignal,
): Promise<{
  variants: Array<{
    params: import('./types').UltraHdrParams;
    metadata: import('./types').UltraHdrGainMapMetadata;
    gainMapBase64: string;
  }>;
}> {
  const res = await apiFetch(
    `/api/projects/${encodeURIComponent(projectId)}/hdr/items/${encodeURIComponent(albumItemId)}/preview`,
    {
      method: 'POST',
      headers: getHeaders(),
      body: JSON.stringify({ variants }),
      signal,
    },
  );
  return handleResponse(res, 'Failed to generate quad Ultra HDR preview');
}

export async function generateUltraHdrGainMaps(
  projectId: string,
  payload: { albumItemIds?: string[]; force?: boolean } = {},
): Promise<{ enqueued: number; skipped?: number; inFlight?: number }> {
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/hdr/generate`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(payload),
  });
  return handleResponse(res, 'Failed to enqueue Ultra HDR generation');
}

export async function exportUltraHdrZip(
  projectId: string,
  payload: { albumItemIds?: string[]; packageName?: string } = {},
): Promise<{ taskId: string }> {
  const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/hdr/export`, {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(payload),
  });
  return handleResponse(res, 'Failed to start Ultra HDR export');
}

/**
 * Where "Open Original" goes for an album item. On a screen that can show HDR, an image with a
 * ready gain map opens as an Ultra HDR JPEG packaged by the server; otherwise it is the file itself.
 */
export function albumOriginalUrl(projectId: string, item: AlbumItem): string {
  if (item.hdr?.status === 'ready' && !item.duration && isHdrDisplaySupported()) {
    return `/api/projects/${encodeURIComponent(projectId)}/hdr/items/${encodeURIComponent(item.id)}/original`;
  }
  return imageDisplayUrl(item.imageUrl);
}

export function parseContentDispositionFilename(disposition: string | null): string | undefined {
  if (!disposition) return undefined;
  const utf8Match = disposition.match(/filename\*\s*=\s*UTF-8''([^;\s]+)/i);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1]);
    } catch {
      // Fall back to the ASCII filename parameter below.
    }
  }
  return disposition.match(/filename="([^"]+)"/i)?.[1];
}

export async function downloadUltraHdrSingle(projectId: string, albumItemId: string): Promise<void> {
  const res = await apiFetch(
    `/api/projects/${encodeURIComponent(projectId)}/hdr/items/${encodeURIComponent(albumItemId)}/download`,
    { headers: getHeaders(false) },
  );
  if (!res.ok) await handleResponse(res, 'Failed to download Ultra HDR image');
  const blob = await res.blob();
  const parsedName = parseContentDispositionFilename(res.headers.get('content-disposition'));
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = parsedName || `${albumItemId.slice(0, 12)}_HDR.jpg`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export async function getUltraHdrQueueStatus(): Promise<UltraHdrQueueStatusResponse> {
  const res = await apiFetch('/api/ultra-hdr/queue-status', { headers: getHeaders(false) });
  return handleResponse<UltraHdrQueueStatusResponse>(res, 'Failed to load Ultra HDR queue status');
}

export interface UltraHdrPresetsResponse {
  builtIn: Array<{ id: import('./types').UltraHdrBuiltInPresetId } & import('./types').UltraHdrLook>;
  custom: import('./types').UltraHdrCustomPreset[];
}

export type UltraHdrPresetInput = Partial<import('./types').UltraHdrLook> & { name?: string };

export async function getUltraHdrPresets(): Promise<UltraHdrPresetsResponse> {
  const res = await apiFetch('/api/ultra-hdr/presets', { headers: getHeaders(false) });
  return handleResponse<UltraHdrPresetsResponse>(res, 'Failed to load Ultra HDR presets');
}

export async function createUltraHdrPreset(input: UltraHdrPresetInput): Promise<import('./types').UltraHdrCustomPreset> {
  const res = await apiFetch('/api/ultra-hdr/presets', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify(input),
  });
  return handleResponse(res, 'Failed to save Ultra HDR preset');
}

export async function updateUltraHdrPreset(presetId: string, input: UltraHdrPresetInput): Promise<import('./types').UltraHdrCustomPreset> {
  const res = await apiFetch(`/api/ultra-hdr/presets/${encodeURIComponent(presetId)}`, {
    method: 'PATCH',
    headers: getHeaders(),
    body: JSON.stringify(input),
  });
  return handleResponse(res, 'Failed to update Ultra HDR preset');
}

export async function deleteUltraHdrPreset(presetId: string): Promise<{ deleted: string }> {
  const res = await apiFetch(`/api/ultra-hdr/presets/${encodeURIComponent(presetId)}`, {
    method: 'DELETE',
    headers: getHeaders(false),
  });
  return handleResponse(res, 'Failed to delete Ultra HDR preset');
}

export async function retryFailedUltraHdr(projectId?: string): Promise<{ retried: number }> {
  const res = await apiFetch('/api/ultra-hdr/queue/retry-failed', {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify({ projectId }),
  });
  return handleResponse(res, 'Failed to retry Ultra HDR tasks');
}

// ── Remix Runner: the user's own machines ──

export interface RunnerCredential {
  id: string;
  clientId: string;
  /** Shown once: the server keeps only a hash. */
  clientSecret: string;
}

export interface RunnerLogLine {
  attempt: number;
  level: 'info' | 'warning' | 'error';
  message: string;
  time: number;
  runnerName?: string;
}

async function runnerRequest<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await apiFetch(path, { method, headers: getHeaders(body !== undefined), body: body === undefined ? undefined : JSON.stringify(body) });
  return handleResponse<T>(res, 'The runner request failed');
}

const runnerPath = (id: string, action = '') => `/api/runners/${encodeURIComponent(id)}${action}`;

export const fetchRunners = () => runnerRequest<RunnerOverview>('GET', '/api/runners');
export const addRunner = (name: string) => runnerRequest<RunnerCredential>('POST', '/api/runners', { name });
export const renameRunner = (id: string, name: string) => runnerRequest<void>('PATCH', runnerPath(id), { name });
export const pauseRunner = (id: string) => runnerRequest<void>('POST', runnerPath(id, '/pause'));
export const resumeRunner = (id: string) => runnerRequest<void>('POST', runnerPath(id, '/resume'));
export const rotateRunnerSecret = (id: string) => runnerRequest<RunnerCredential>('POST', runnerPath(id, '/rotate-secret'));
export const removeRunner = (id: string) => runnerRequest<void>('DELETE', runnerPath(id));
export const saveRunnerWait = (waitMinutes: number) => runnerRequest<void>('PUT', '/api/runners/settings', { waitMinutes });
export const fetchRunnerSettings = () => runnerRequest<RunnerServerSettings>('GET', '/api/admin/runner-settings');
export const saveRunnerSettings = (settings: RunnerServerSettings) => runnerRequest<RunnerServerSettings>('PUT', '/api/admin/runner-settings', settings);

export async function fetchRunnerJobs(projectId: string): Promise<RunnerJobStatus[]> {
  return (await runnerRequest<{ jobs: RunnerJobStatus[] }>('GET', `/api/runners/jobs?projectId=${encodeURIComponent(projectId)}`)).jobs;
}

/** Stop jobs on the user's own runners; they become drafts again. Returns the ones that were stopped. */
export async function cancelRunnerJobs(jobIds: string[]): Promise<string[]> {
  return (await runnerRequest<{ cancelled: string[] }>('POST', '/api/runners/jobs/cancel', { jobIds })).cancelled;
}

export async function fetchRunnerJobLogs(jobId: string): Promise<RunnerLogLine[]> {
  return (await runnerRequest<{ logs: RunnerLogLine[] }>('GET', `/api/runners/jobs/${encodeURIComponent(jobId)}/logs`)).logs;
}
