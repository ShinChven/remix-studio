import type { PrismaClient } from '@prisma/client';
import { encrypt, decrypt } from '../../utils/crypto';
import {
  DriveAuthError,
  DriveFactory,
  DriveNotFoundError,
  type DriveProfile,
  type DriveSession,
  type DriveTokenRefreshHandler,
  type DriveTokenSet,
  type IDriveProvider,
} from './index';

/** A connection as exposed to the client — never carries secrets. */
export interface PublicDriveConnection {
  id: string;
  kind: 'drive';
  platform: string;
  accountId: string;
  displayName: string | null;
  email: string | null;
  avatarUrl: string | null;
  folderId: string | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}

const PUBLIC_FIELDS = {
  id: true,
  provider: true,
  accountId: true,
  displayName: true,
  email: true,
  avatarUrl: true,
  folderId: true,
  status: true,
  createdAt: true,
  updatedAt: true,
} as const;

type PublicRow = {
  id: string;
  provider: string;
  accountId: string;
  displayName: string | null;
  email: string | null;
  avatarUrl: string | null;
  folderId: string | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
};

function toPublic(row: PublicRow): PublicDriveConnection {
  const { provider, ...rest } = row;
  return { ...rest, kind: 'drive', platform: provider };
}

export async function listDriveConnections(
  prisma: PrismaClient,
  userId: string,
): Promise<PublicDriveConnection[]> {
  const rows = await prisma.driveConnection.findMany({
    where: { userId },
    select: PUBLIC_FIELDS,
    orderBy: { createdAt: 'desc' },
  });
  return rows.map(toPublic);
}

/**
 * Store a freshly authorized drive. Reconnecting the same remote account
 * refreshes the existing row rather than piling up duplicates, and any
 * placeholder row left by the single-slot Google Drive migration is folded in.
 */
export async function upsertDriveConnection(
  prisma: PrismaClient,
  args: { userId: string; provider: string; tokens: DriveTokenSet; profile: DriveProfile },
): Promise<PublicDriveConnection> {
  const { userId, provider, tokens, profile } = args;

  await prisma.driveConnection.deleteMany({
    where: { userId, provider, accountId: { startsWith: 'legacy:' } },
  });

  const secrets = {
    accessToken: tokens.accessToken ? encrypt(tokens.accessToken) : null,
    refreshToken: tokens.refreshToken ? encrypt(tokens.refreshToken) : null,
    expiresAt: tokens.expiresAt ?? null,
    scopes: tokens.scopes ?? undefined,
  };

  const row = await prisma.driveConnection.upsert({
    where: { userId_provider_accountId: { userId, provider, accountId: profile.accountId } },
    update: {
      ...secrets,
      status: 'active',
      displayName: profile.displayName ?? null,
      email: profile.email ?? null,
      avatarUrl: profile.avatarUrl ?? null,
    },
    create: {
      userId,
      provider,
      accountId: profile.accountId,
      ...secrets,
      status: 'active',
      displayName: profile.displayName ?? null,
      email: profile.email ?? null,
      avatarUrl: profile.avatarUrl ?? null,
    },
    select: PUBLIC_FIELDS,
  });

  return toPublic(row);
}

export interface LoadedDriveConnection {
  id: string;
  provider: string;
  displayName: string | null;
  session: DriveSession;
}

/** Load a connection and decrypt its secrets for use by a provider. */
export async function loadDriveConnection(
  prisma: PrismaClient,
  userId: string,
  connectionId: string,
): Promise<LoadedDriveConnection | null> {
  const row = await prisma.driveConnection.findFirst({ where: { id: connectionId, userId } });
  if (!row) return null;

  return {
    id: row.id,
    provider: row.provider,
    displayName: row.displayName,
    session: {
      accessToken: row.accessToken ? decrypt(row.accessToken) : undefined,
      refreshToken: row.refreshToken ? decrypt(row.refreshToken) : undefined,
      folderId: row.folderId,
    },
  };
}

/** Persist rotated secrets handed back by a provider mid-upload. */
export async function saveRefreshedTokens(
  prisma: PrismaClient,
  connectionId: string,
  tokens: DriveTokenSet,
): Promise<void> {
  await prisma.driveConnection.update({
    where: { id: connectionId },
    data: {
      accessToken: tokens.accessToken ? encrypt(tokens.accessToken) : undefined,
      refreshToken: tokens.refreshToken ? encrypt(tokens.refreshToken) : undefined,
      expiresAt: tokens.expiresAt ?? undefined,
      status: 'active',
    },
  });
}

export async function markDriveConnectionExpired(
  prisma: PrismaClient,
  connectionId: string,
): Promise<void> {
  await prisma.driveConnection
    .update({ where: { id: connectionId }, data: { status: 'expired' } })
    .catch(() => {});
}

export interface OpenDriveConnection {
  provider: IDriveProvider;
  session: DriveSession;
  onTokenRefresh: DriveTokenRefreshHandler;
}

/**
 * Run `use` against one of the user's drives, saving the secrets it rotates and
 * marking the connection expired when its authorization no longer works.
 */
export async function withDriveConnection<T>(
  prisma: PrismaClient,
  userId: string,
  connectionId: string,
  use: (drive: OpenDriveConnection) => Promise<T>,
): Promise<T> {
  const connection = await loadDriveConnection(prisma, userId, connectionId);
  if (!connection) throw new DriveNotFoundError('That drive is no longer connected.');
  try {
    return await use({
      provider: DriveFactory.getProvider(connection.provider),
      session: connection.session,
      onTokenRefresh: (tokens) => saveRefreshedTokens(prisma, connection.id, tokens),
    });
  } catch (error) {
    if (error instanceof DriveAuthError) await markDriveConnectionExpired(prisma, connection.id);
    throw error;
  }
}

/**
 * How a failed drive call is answered. Never 401: the client takes that as its
 * own session having ended.
 */
export function driveErrorAnswer(error: unknown): { status: 404 | 409 | 502; message: string } {
  if (error instanceof DriveAuthError) return { status: 409, message: error.message };
  if (error instanceof DriveNotFoundError) return { status: 404, message: error.message };
  // fetch reports every network failure as a bare TypeError.
  if (error instanceof TypeError || !(error instanceof Error)) {
    return { status: 502, message: 'Could not reach the drive. Please try again.' };
  }
  return { status: 502, message: error.message };
}
