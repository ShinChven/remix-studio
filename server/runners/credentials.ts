import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import type { Context } from 'hono';
import { RUNNER_SCOPE } from '../auth/scopes';
import { checkRateLimit, rateLimitRetryAfter } from '../utils/rate-limiter';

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

  const accessToken = newSecret(32);
  await prisma.oAuthAccessToken.create({
    data: {
      token: hashSecret(accessToken),
      clientId: client.clientId,
      userId: client.runner.userId,
      scope: RUNNER_SCOPE,
      expiresAt: new Date(Date.now() + TOKEN_SECONDS * 1000),
    },
  });
  c.header('Cache-Control', 'no-store');
  return c.json({ access_token: accessToken, token_type: 'Bearer', expires_in: TOKEN_SECONDS, scope: RUNNER_SCOPE });
}

function tooMany(c: Context, retryAfter: number) {
  c.header('Retry-After', String(Math.max(1, retryAfter)));
  return c.json({ error: 'slow_down', error_description: 'Too many token requests. Try again later.' }, 429);
}
