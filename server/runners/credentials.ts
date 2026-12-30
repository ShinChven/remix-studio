import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import type { Context } from 'hono';
import { RUNNER_SCOPE } from '../auth/scopes';
import { checkRateLimit, rateLimitRetryAfter } from '../utils/rate-limiter';
import type { RunnerAuthorizations } from './authorizations';
import { RUNNER_APP_ID } from './protocol';

const TOKEN_SECONDS = 60 * 60;
/** One runner needs one token an hour. This leaves room for restarts, not for a loop. */
const MAX_TOKENS = { bucket: 'runner-token', maxAttempts: 30, windowMs: 10 * 60 * 1000 };
const MAX_REFUSALS = { bucket: 'runner-token-refused', maxAttempts: 10, windowMs: 10 * 60 * 1000 };

export const hashSecret = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
export const newSecret = (bytes: number) => crypto.randomBytes(bytes).toString('base64url');

/**
 * The OAuth client_credentials grant, for runners only: a machine signs in as
 * itself, on behalf of the user it is registered to. There is no refresh token,
 * since the runner can always ask again.
 */
export async function handleClientCredentialsGrant(c: Context, prisma: PrismaClient, clientId: string | undefined, clientSecret: string | undefined) {
  const keyParts = [clientId?.slice(0, 200)];
  const retryAfter = rateLimitRetryAfter({ ...MAX_REFUSALS, keyParts });
  if (retryAfter > 0) return tooMany(c, retryAfter);

  const client = clientId
    ? await prisma.oAuthClient.findUnique({
        where: { clientId },
        include: { createdBy: { select: { status: true } }, runner: { select: { userId: true, disabled: true } } },
      })
    : null;
  const secretMatches = !!client?.clientSecretHash && !!clientSecret
    && crypto.timingSafeEqual(Buffer.from(hashSecret(clientSecret), 'hex'), Buffer.from(client.clientSecretHash, 'hex'));
  // One answer for every reason, so a guess learns nothing.
  if (!client?.runner || !secretMatches || client.createdByUserId !== client.runner.userId || client.createdBy?.status !== 'active' || client.runner.disabled) {
    checkRateLimit({ ...MAX_REFUSALS, keyParts });
    return c.json({ error: 'invalid_client', error_description: 'Unknown runner, wrong secret, or the runner is disabled' }, 401);
  }
  if (!checkRateLimit({ ...MAX_TOKENS, keyParts })) return tooMany(c, rateLimitRetryAfter({ ...MAX_TOKENS, keyParts }));

  c.header('Cache-Control', 'no-store');
  // Only the holder of the right secret gets this far, so it may know the reason.
  if (client.clientSecretExpiresAt && client.clientSecretExpiresAt <= new Date()) {
    return c.json({ error: 'invalid_client', error_description: 'This runner\'s access has expired' }, 401);
  }
  return c.json(await issueToken(prisma, client.clientId, client.runner.userId, client.clientSecretExpiresAt));
}

/**
 * The OAuth device_code grant, for runners only: the runner asks until its user
 * has answered on the authorize page. With its first token it gets the client ID
 * and secret it signs in with from then on.
 */
export async function handleDeviceCodeGrant(c: Context, prisma: PrismaClient, authorizations: RunnerAuthorizations, clientId: string | undefined, params: Record<string, string>) {
  c.header('Cache-Control', 'no-store');
  if (clientId !== RUNNER_APP_ID) return c.json({ error: 'unauthorized_client', error_description: 'This grant is only for Remix Runner' }, 400);
  const { device_code: deviceCode, code_verifier: codeVerifier } = params;
  if (!deviceCode || !codeVerifier) return c.json({ error: 'invalid_request', error_description: 'device_code and code_verifier are required' }, 400);
  const result = await authorizations.collect(deviceCode, codeVerifier);
  if ('error' in result) return c.json({ error: result.error, error_description: result.description }, 400);
  const { credential, userId, name, expiresAt } = result;
  return c.json({
    ...await issueToken(prisma, credential.clientId, userId, expiresAt),
    client_id: credential.clientId,
    client_secret: credential.clientSecret,
    // As in RFC 7591: seconds since 1970, or 0 for never.
    client_secret_expires_at: expiresAt ? Math.floor(expiresAt.getTime() / 1000) : 0,
    runner_name: name,
  });
}

/** A token never outlives the credential it was issued for. */
async function issueToken(prisma: PrismaClient, clientId: string, userId: string, credentialExpiresAt: Date | null) {
  const accessToken = newSecret(32);
  const now = Date.now();
  const expiresAt = Math.min(now + TOKEN_SECONDS * 1000, credentialExpiresAt?.getTime() ?? Infinity);
  await prisma.oAuthAccessToken.create({
    data: { token: hashSecret(accessToken), clientId, userId, scope: RUNNER_SCOPE, expiresAt: new Date(expiresAt) },
  });
  return { access_token: accessToken, token_type: 'Bearer', expires_in: Math.floor((expiresAt - now) / 1000), scope: RUNNER_SCOPE };
}

function tooMany(c: Context, retryAfter: number) {
  c.header('Retry-After', String(Math.max(1, retryAfter)));
  return c.json({ error: 'slow_down', error_description: 'Too many token requests. Try again later.' }, 429);
}
