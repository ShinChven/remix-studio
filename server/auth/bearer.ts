import crypto from 'crypto';
import type { PrismaClient } from '@prisma/client';
import { scopesFromStored, type Scope } from './scopes';

/**
 * Bearer tokens for programs acting for a user: OAuth access tokens issued by
 * /token, and personal access tokens the user creates in the app. Both are
 * stored as a SHA-256 hash of the token and carry a set of scopes.
 */

export interface BearerPrincipal {
  userId: string;
  scopes: Set<Scope>;
  kind: 'oauth' | 'pat';
  /** Row id of the token, for per-token rate limits. */
  tokenId: string;
  /** OAuth client the token was issued to; null for personal access tokens. */
  clientId: string | null;
}

/** How often a token's last-used time is written, at most. */
const LAST_USED_WRITE_INTERVAL_MS = 60_000;

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** The origin a client reached this server at, honoring a proxy's forwarded headers. */
export function requestBaseUrl(req: Request): string {
  const forwardedProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  const forwardedHost = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  if (forwardedProto && forwardedHost) {
    return `${forwardedProto.toLowerCase()}://${forwardedHost}`;
  }
  return new URL(req.url).origin;
}

/** The token from an `Authorization: Bearer …` header, or null. */
export function readBearerToken(authHeader: string | undefined | null): string | null {
  const match = authHeader?.match(/^Bearer\s+(\S+)\s*$/i);
  return match ? match[1] : null;
}

function isStale(lastUsedAt: Date | null, now: number): boolean {
  return !lastUsedAt || now - lastUsedAt.getTime() >= LAST_USED_WRITE_INTERVAL_MS;
}

/**
 * Look up the token in an Authorization header. Returns null for a missing,
 * unknown, revoked or expired token, and for a token whose user is disabled.
 */
export async function resolveBearer(prisma: PrismaClient, authHeader: string | undefined | null): Promise<BearerPrincipal | null> {
  const raw = readBearerToken(authHeader);
  if (!raw) return null;
  const tokenHash = sha256(raw);
  const now = Date.now();

  let principal: BearerPrincipal | null = null;

  const oauthToken = await prisma.oAuthAccessToken.findUnique({ where: { token: tokenHash } });
  if (oauthToken && !oauthToken.revoked && oauthToken.expiresAt.getTime() > now) {
    principal = {
      userId: oauthToken.userId,
      scopes: scopesFromStored(oauthToken.scope),
      kind: 'oauth',
      tokenId: oauthToken.id,
      clientId: oauthToken.clientId,
    };
    if (isStale(oauthToken.lastUsedAt, now)) {
      prisma.oAuthAccessToken.update({ where: { id: oauthToken.id }, data: { lastUsedAt: new Date(now) } }).catch(() => {});
    }
  } else {
    const pat = await prisma.personalAccessToken.findUnique({ where: { tokenHash } });
    if (pat && !pat.revoked && (!pat.expiresAt || pat.expiresAt.getTime() > now)) {
      principal = {
        userId: pat.userId,
        scopes: scopesFromStored(pat.scope),
        kind: 'pat',
        tokenId: pat.id,
        clientId: null,
      };
      if (isStale(pat.lastUsedAt, now)) {
        prisma.personalAccessToken.update({ where: { id: pat.id }, data: { lastUsedAt: new Date(now) } }).catch(() => {});
      }
    }
  }

  if (!principal) return null;

  // A disabled account keeps its tokens on record but cannot use them.
  const user = await prisma.user.findUnique({ where: { id: principal.userId }, select: { status: true } });
  if (!user || user.status === 'disabled') return null;

  return principal;
}

/** Whether the principal holds at least one of the scopes. */
export function hasAnyScope(principal: BearerPrincipal, scopes: readonly Scope[]): boolean {
  return scopes.some((scope) => principal.scopes.has(scope));
}

/**
 * A `WWW-Authenticate` value for a bearer challenge (RFC 6750 §3), pointing
 * clients at the resource's metadata (RFC 9728 §5.1) and naming the scopes
 * the resource needs, which MCP clients request when they sign in.
 */
export function bearerChallenge(options: {
  resourceMetadataUrl: string;
  scope: string;
  error?: 'invalid_token' | 'insufficient_scope';
  errorDescription?: string;
}): string {
  const parts = ['realm="remix-studio"'];
  if (options.error) parts.push(`error="${options.error}"`);
  if (options.errorDescription) parts.push(`error_description="${options.errorDescription.replace(/["\\]/g, '')}"`);
  parts.push(`scope="${options.scope}"`);
  parts.push(`resource_metadata="${options.resourceMetadataUrl}"`);
  return `Bearer ${parts.join(', ')}`;
}
