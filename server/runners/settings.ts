import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { RunnerServerSettings } from '../../src/types';

const SETTING_KEY = 'remix-runner';

const settingsSchema = z.object({
  heartbeatSeconds: z.number().int().min(5).max(60),
  leaseSeconds: z.number().int().min(30).max(600),
  claimWaitSeconds: z.number().int().min(5).max(50),
  maxRunnersPerUser: z.number().int().min(1).max(1000),
  maxWaitingJobsPerUser: z.number().int().min(1).max(100_000),
  minRunnerVersion: z.string().regex(/^\d+(\.\d+){0,3}$/),
}).refine((settings) => settings.leaseSeconds >= 3 * settings.heartbeatSeconds, {
  message: 'The lost-runner limit must be at least 3 heartbeats.',
  path: ['leaseSeconds'],
});

export const DEFAULT_RUNNER_SETTINGS: RunnerServerSettings = {
  heartbeatSeconds: 20,
  leaseSeconds: 90,
  claimWaitSeconds: 25,
  maxRunnersPerUser: 10,
  maxWaitingJobsPerUser: 1000,
  minRunnerVersion: '0.1.0',
};

/** The admin's runner settings: read from the database once, then kept in memory. */
export class RunnerSettingsStore {
  private cached?: Promise<RunnerServerSettings>;

  constructor(private prisma: PrismaClient) {}

  get(): Promise<RunnerServerSettings> {
    this.cached ??= this.load().catch((error) => {
      this.cached = undefined;
      throw error;
    });
    return this.cached;
  }

  /** Throws a ZodError for values outside their limits. */
  async update(changes: unknown): Promise<RunnerServerSettings> {
    const settings = settingsSchema.parse({ ...(await this.get()), ...(changes as object) });
    const value = JSON.stringify(settings);
    await this.prisma.systemSetting.upsert({ where: { key: SETTING_KEY }, create: { key: SETTING_KEY, value }, update: { value } });
    this.cached = Promise.resolve(settings);
    return settings;
  }

  private async load(): Promise<RunnerServerSettings> {
    const row = await this.prisma.systemSetting.findUnique({ where: { key: SETTING_KEY } });
    if (!row) return DEFAULT_RUNNER_SETTINGS;
    let stored: unknown;
    try {
      stored = JSON.parse(row.value);
    } catch {
      return DEFAULT_RUNNER_SETTINGS;
    }
    const parsed = settingsSchema.safeParse({ ...DEFAULT_RUNNER_SETTINGS, ...(stored as object) });
    return parsed.success ? parsed.data : DEFAULT_RUNNER_SETTINGS;
  }
}
