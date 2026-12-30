import type { PrismaClient, RunnerAuthorization } from '@prisma/client';
import type { RunnerInfo } from '../../src/types';
import { verifyCodeChallenge } from '../auth/pkce';
import { hashSecret, newSecret } from './credentials';
import type { AuthorizationRequest } from './protocol';
import { isOnline, RunnerRequestError, type RunnerCredential, type RunnerService } from './runner-service';

/** How long a user can let a runner work before it has to be authorized again. */
export const ACCESS_DAYS = [7, 30, 90, 365];
export const DEFAULT_ACCESS_DAYS = 30;

const LIFETIME_SECONDS = 30 * 60;
/** How long a runner waits between two questions. */
const POLL_SECONDS = 3;
/** Starts the installation ID of a machine that is gone after its session, such as one on Colab. */
const TEMPORARY = 'temporary-';

/** What the authorize page shows about a runner that is waiting. */
export interface WaitingRunner {
  name: string;
  version: string;
  hardware: NonNullable<RunnerInfo['hardware']>;
  /** The runner of the user's that this machine is, or takes over. Authorizing signs it in again instead of adding one. */
  existing?: { id: string; name: string };
  /** Why it cannot be authorized right now. */
  problem?: string;
}

export type CollectResult =
  | { error: 'authorization_pending' | 'access_denied' | 'expired_token' | 'invalid_grant'; description: string }
  | { credential: RunnerCredential; userId: string; name: string; expiresAt: Date | null };

/**
 * The OAuth device flow (RFC 8628) for runners: a runner starts an
 * authorization from its command line and shows a link, a signed-in user
 * authorizes it there, and the runner, which keeps asking, gets a credential
 * of its own. The link carries an ID too long to guess, so there is no code to
 * type. Knowing the link is not enough to get the credential: that takes the
 * device code and the PKCE verifier, which only the runner has.
 */
export class RunnerAuthorizations {
  constructor(private prisma: PrismaClient, private service: RunnerService) {}

  async start(request: AuthorizationRequest) {
    const deviceCode = newSecret(32);
    const requestId = newSecret(24);
    await this.prisma.runnerAuthorization.create({
      data: {
        requestId,
        deviceCodeHash: hashSecret(deviceCode),
        codeChallenge: request.code_challenge,
        name: request.runner_name,
        version: request.runner_version,
        hardware: { platform: request.platform, device: request.device, memoryGb: request.memory_gb },
        installationId: request.installation_id,
        expiresAt: new Date(Date.now() + LIFETIME_SECONDS * 1000),
      },
    });
    return { deviceCode, requestId, expiresIn: LIFETIME_SECONDS, interval: POLL_SECONDS };
  }

  /** The runner waiting under this link, or null once it was answered or has expired. */
  async waiting(userId: string, requestId: string): Promise<WaitingRunner | null> {
    const request = await this.prisma.runnerAuthorization.findFirst({ where: { requestId, status: 'pending', expiresAt: { gt: new Date() } } });
    if (!request) return null;
    const existing = await this.runnerOn(userId, request);
    return {
      name: request.name,
      version: request.version,
      hardware: request.hardware as unknown as WaitingRunner['hardware'],
      existing: existing && { id: existing.id, name: existing.name },
      problem: existing
        ? (existing.disabled ? 'This runner was disabled by the administrator.' : undefined)
        : await this.service.limitProblem(userId),
    };
  }

  /** `accessDays` null means until the user removes it. Returns false if the request was already answered or has expired. */
  async answer(userId: string, requestId: string, answer: { status: 'approved'; accessDays: number | null } | { status: 'denied' }): Promise<boolean> {
    const { count } = await this.prisma.runnerAuthorization.updateMany({
      where: { requestId, status: 'pending', expiresAt: { gt: new Date() } },
      data: { ...answer, userId },
    });
    return count === 1;
  }

  /**
   * What the runner gets when it asks. The credential is made only now, so a
   * runner that gave up leaves nothing behind and no secret is ever stored.
   */
  async collect(deviceCode: string, codeVerifier: string): Promise<CollectResult> {
    const request = await this.prisma.runnerAuthorization.findUnique({
      where: { deviceCodeHash: hashSecret(deviceCode) },
      include: { user: { select: { status: true } } },
    });
    if (!request || request.expiresAt <= new Date()) return { error: 'expired_token', description: 'This link has expired. Start again.' };
    if (!verifyCodeChallenge(codeVerifier, request.codeChallenge)) return { error: 'invalid_grant', description: 'PKCE verification failed' };
    if (request.status === 'pending') return { error: 'authorization_pending', description: 'Not authorized yet.' };

    // Whoever deletes it may use it, so two requests at once cannot both get a credential.
    const { count } = await this.prisma.runnerAuthorization.deleteMany({ where: { id: request.id } });
    if (count === 0) return { error: 'expired_token', description: 'This link was already used. Start again.' };
    if (request.status !== 'approved' || !request.userId || request.user?.status !== 'active') {
      return { error: 'access_denied', description: 'The request was declined.' };
    }
    try {
      const existing = await this.runnerOn(request.userId, request);
      const expiresAt = request.accessDays === null ? null : new Date(Date.now() + request.accessDays * 24 * 60 * 60 * 1000);
      const credential = existing
        ? await this.service.rotateSecret(request.userId, existing.id, expiresAt)
        : await this.service.add(request.userId, request.name, { installationId: request.installationId, expiresAt });
      return { credential, userId: request.userId, name: existing?.name ?? request.name, expiresAt };
    } catch (error) {
      if (error instanceof RunnerRequestError) return { error: 'access_denied', description: error.message };
      throw error;
    }
  }

  /**
   * The user's runner on the same installation. A temporary machine has a new
   * installation every session, so it takes over an earlier one that is offline:
   * the one with its name, or else the last one seen. Otherwise every Colab
   * session would add another runner.
   */
  private async runnerOn(userId: string, { installationId, name }: Pick<RunnerAuthorization, 'installationId' | 'name'>) {
    const temporary = installationId.startsWith(TEMPORARY);
    const [runners, { leaseSeconds }] = await Promise.all([
      this.prisma.runner.findMany({
        where: { userId, installationId: temporary ? { startsWith: TEMPORARY } : installationId },
        orderBy: [{ lastSeenAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
      }),
      this.service.settings.get(),
    ]);
    const same = runners.find((runner) => runner.installationId === installationId);
    if (same || !temporary) return same;
    const offline = runners.filter((runner) => !runner.disabled && !isOnline(runner, leaseSeconds));
    return offline.find((runner) => runner.name === name) ?? offline[0];
  }
}
