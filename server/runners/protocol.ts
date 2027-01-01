import { z } from 'zod';

/**
 * Messages between this server and Remix Runner, protocol version 1. The runner
 * keeps the same formats in `src/remix_runner/protocol.py`.
 *
 * Fields a newer runner might add are ignored, so it can still talk to an older
 * server; everything known is checked for type, size and range.
 */
export const RUNNER_PROTOCOL = 1;

const name = z.string().trim().min(1).max(200).regex(/^[^\p{Cc}<>]*$/u, 'must be plain text');
const slug = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/);
const seconds = z.number().positive().max(86_400);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const strength = z.number().min(-4).max(4);

const mediaLimit = z.object({
  maxFiles: z.number().int().min(1).max(100),
  roles: z.array(z.enum(['reference', 'first_frame', 'last_frame'])).min(1).max(10),
  minSeconds: seconds.optional(),
  maxSeconds: seconds.optional(),
  maxTotalSeconds: seconds.optional(),
});

export const modelManifestSchema = z.object({
  id: slug,
  name,
  category: z.enum(['image', 'video']),
  version: slug,
  revision: name,
  backend: name,
  options: z.object({
    aspectRatios: z.array(name).max(50).default([]),
    qualities: z.array(name).max(20).default([]),
    supportsReferenceImages: z.boolean().default(false),
    resolutions: z.array(name).max(20).optional(),
    durations: z.array(z.number().int().min(1).max(3600)).max(100).optional(),
  }),
  inputLimits: z.object({
    maxFiles: z.number().int().min(0).max(100),
    image: mediaLimit.optional(),
    video: mediaLimit.optional(),
    audio: mediaLimit.optional(),
  }),
  outputs: z.array(z.enum(['image', 'video'])).min(1).max(2),
  // "upscale" enlarges one file without a prompt; its qualities or resolutions are scales such as "4x",
  // or a size to reach such as "4K".
  // Left out by a model that makes something from a prompt.
  task: z.literal('upscale').nullish(),
  // Left out by a model that takes no LoRAs.
  loras: z.object({
    max: z.number().int().min(1).max(20),
    items: z.array(z.object({
      key: sha256,
      name,
      strength,
      trigger: z.string().max(1000).nullish(),
      partial: z.boolean().default(false),
    })).max(1000).default([]),
  }).nullish(),
});
export type ModelManifest = z.infer<typeof modelManifestSchema>;

/** The client ID every runner uses until it has a credential of its own. */
export const RUNNER_APP_ID = 'remix-runner';

/** What a runner sends to be authorized. These are form fields, as OAuth has them, so numbers arrive as text. */
export const authorizationRequestSchema = z.object({
  client_id: z.literal(RUNNER_APP_ID),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code_challenge_method: z.literal('S256'),
  runner_name: name.max(100),
  runner_version: name,
  installation_id: name,
  platform: name,
  device: name,
  memory_gb: z.coerce.number().int().min(1).max(1_000_000),
});
export type AuthorizationRequest = z.infer<typeof authorizationRequestSchema>;

export const sessionRequestSchema = z.object({
  protocol: z.literal(RUNNER_PROTOCOL),
  installationId: name,
  runnerVersion: name,
  hardware: z.object({ platform: name, device: name, memoryGb: z.number().int().min(1).max(1_000_000) }),
  slots: z.number().int().min(1).max(8).default(1),
  models: z.array(modelManifestSchema).max(50),
});
export type SessionRequest = z.infer<typeof sessionRequestSchema>;

const attempt = z.number().int().min(1);
export const heldTaskSchema = z.object({ id: z.string().min(1).max(200), attempt });
export type HeldTask = z.infer<typeof heldTaskSchema>;
export const heartbeatRequestSchema = z.object({ tasks: z.array(heldTaskSchema).max(100).default([]) });
export const claimRequestSchema = z.object({ sessionId: z.string().min(1).max(200) });

const stage = z.enum(['inputs', 'text', 'references', 'denoise', 'decode', 'upload']);
const event = { seq: z.number().int().min(1).max(2 ** 31 - 1), time: z.iso.datetime({ offset: true }) };
const progressEvent = z.object({
  kind: z.literal('progress'),
  ...event,
  stage,
  step: z.number().int().min(0).max(100_000).optional(),
  total: z.number().int().min(1).max(100_000).optional(),
  cached: z.boolean().optional(),
});
const logEvent = z.object({
  kind: z.literal('log'),
  ...event,
  level: z.enum(['info', 'warning', 'error']),
  message: z.string().max(2000),
});
export const eventsRequestSchema = z.object({
  attempt,
  events: z.array(z.discriminatedUnion('kind', [progressEvent, logEvent])).max(500),
});
export type RunnerEvent = z.infer<typeof eventsRequestSchema>['events'][number];
export type RunnerProgress = Pick<z.infer<typeof progressEvent>, 'seq' | 'stage' | 'step' | 'total'>;

export const completeRequestSchema = z.object({
  attempt,
  seed: z.number().int().min(0).max(2 ** 32 - 1),
  width: z.number().int().min(1).max(100_000),
  height: z.number().int().min(1).max(100_000),
  stageSeconds: z.record(z.string().max(50), z.number().min(0)).default({}),
});
export type CompleteRequest = z.infer<typeof completeRequestSchema>;

export const failRequestSchema = z.object({
  attempt,
  code: slug,
  message: z.string().max(2000),
  retryable: z.boolean(),
});
export type FailRequest = z.infer<typeof failRequestSchema>;

export interface TaskInput {
  index: number;
  type: 'image' | 'video' | 'audio';
  role: 'reference' | 'first_frame' | 'last_frame';
  mimeType: string;
  bytes: number;
  sha256: string;
  durationSeconds?: number;
}

export interface TaskOptions {
  aspectRatio?: string;
  quality?: string;
  resolution?: string;
  duration?: number;
  seed?: number;
  /** Has to be in the options: a runner ignores what it does not know outside them, and refuses it here. */
  loras?: { key: string; strength: number }[];
}

/** What RunnerTask.request holds. `storageKey` stays on the server. */
export interface RunnerTaskRequest {
  /** Empty for a model that enlarges. */
  prompt: string;
  options: TaskOptions;
  inputs: (TaskInput & { storageKey: string })[];
  output: { type: 'image' | 'video' };
  /** The names of `options.loras`, for messages. Stays on the server. */
  loraNames?: string[];
}

/** An error the runner API answers with. */
export class RunnerApiError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 422 | 429, readonly code: string, message: string) {
    super(message);
    this.name = 'RunnerApiError';
  }
}

export const sessionGone = () => new RunnerApiError(410, 'session_gone', 'This session has ended. Open a new one.');
/** The same answer for a deleted task, a reassigned one and another user's, so none can be told apart. */
export const taskGone = () => new RunnerApiError(410, 'task_not_found', 'Task not found, or no longer held by this runner.');
