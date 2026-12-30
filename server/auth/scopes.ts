/**
 * The scopes an OAuth access token or personal access token can carry, and
 * what each one lets its holder do.
 *
 * - `mcp:tools` is full access through the MCP server at /mcp: every tool,
 *   reads and writes alike. It does not open the external API.
 * - The `library:*` and `album:*` scopes open the external API at /api/open.
 *   A write scope does not include its read scope.
 *
 * - `runner:work` opens only the runner API at /api/runner/v1. It belongs to the
 *   credentials of the user's runners, made when the user adds a runner or
 *   authorizes one: no client can register for it or ask for it, and no personal
 *   access token can carry it, so it is not in SCOPES.
 *
 * A request that names no scope gets `mcp:tools`, which is what every client
 * received before scopes existed.
 */

export const SCOPES = ['mcp:tools', 'library:read', 'library:write', 'album:read', 'album:write'] as const;
export type PublicScope = (typeof SCOPES)[number];

export const RUNNER_SCOPE = 'runner:work';
export type Scope = PublicScope | typeof RUNNER_SCOPE;

export const DEFAULT_SCOPE: PublicScope = 'mcp:tools';

/** Scopes the external API at /api/open accepts. */
export const OPEN_API_SCOPES: readonly PublicScope[] = ['library:read', 'library:write', 'album:read', 'album:write'];

/** What each scope allows, worded for the consent page and the token form. */
export const SCOPE_DESCRIPTIONS: Record<PublicScope, string> = {
  'mcp:tools': 'Use every Remix Studio tool through MCP: read, create, change and delete your projects, libraries, albums and campaigns',
  'library:read': 'Read your libraries and download the files and text in them',
  'library:write': 'Create libraries and add text and files to them',
  'album:read': 'Read your project albums and download their files',
  'album:write': 'Create albums and add text and files to them',
};

/** Whether a client may ask for this scope. */
export function isScope(value: string): value is PublicScope {
  return (SCOPES as readonly string[]).includes(value);
}

/** Scopes in the fixed order SCOPES lists them, without repeats. */
export function sortScopes(scopes: Iterable<Scope>): PublicScope[] {
  const set = new Set<Scope>(scopes);
  return SCOPES.filter((scope) => set.has(scope));
}

/** The space-separated form OAuth uses, in canonical order. */
export function formatScopes(scopes: Iterable<Scope>): string {
  return sortScopes(scopes).join(' ');
}

export type ScopeParseResult = { ok: true; scopes: PublicScope[] } | { ok: false; unknown: string[] };

/**
 * Read a space-separated scope string as a client sends it. Empty or missing
 * means the default scope. Any value this server does not know fails the
 * whole request, so a client never gets less than it asked for in silence.
 */
export function parseScopeParam(value: string | null | undefined): ScopeParseResult {
  const parts = (value ?? '').split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { ok: true, scopes: [DEFAULT_SCOPE] };
  const unknown = parts.filter((part) => !isScope(part));
  if (unknown.length > 0) return { ok: false, unknown: [...new Set(unknown)] };
  return { ok: true, scopes: sortScopes(parts as PublicScope[]) };
}

/**
 * Read the scope stored with a token. Tokens issued before scopes existed
 * have none stored and were issued for MCP, so they get `mcp:tools`. Unknown
 * values in a stored string are dropped rather than trusted.
 */
export function scopesFromStored(stored: string | null | undefined): Set<Scope> {
  const parts = (stored ?? '').split(/\s+/).filter(Boolean);
  if (parts.length === 0) return new Set([DEFAULT_SCOPE]);
  return new Set(parts.filter((part): part is Scope => part === RUNNER_SCOPE || isScope(part)));
}
