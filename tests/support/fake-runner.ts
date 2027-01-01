// A runner without a GPU: signs in with its own credential and works through
// the real runner API, exactly as the Python program does.
import crypto from 'node:crypto';
import { modelKeyOf } from '../../server/runners/models';
import type { ModelManifest } from '../../server/runners/protocol';
import type { TestApp, TestClient, TestResponse } from './test-app';

export const IMAGE_MODEL: ModelManifest = {
  id: 'minimax-h3-image',
  name: 'MiniMax H3 Image (INT8)',
  category: 'image',
  version: 'int8',
  revision: 'test-1',
  backend: 'mlx',
  options: { aspectRatios: ['1:1', '3:2', '16:9'], qualities: ['2K', '4K'], supportsReferenceImages: true },
  inputLimits: { maxFiles: 16, image: { maxFiles: 16, roles: ['reference'] } },
  outputs: ['image'],
};

export const VIDEO_MODEL: ModelManifest = {
  id: 'made-up-video',
  name: 'Made-up Video',
  category: 'video',
  version: 'v1',
  revision: 'test-1',
  backend: 'cuda',
  options: { aspectRatios: ['1:1', '16:9'], qualities: [], supportsReferenceImages: true, resolutions: ['720p'], durations: [2, 4] },
  inputLimits: {
    maxFiles: 5,
    image: { maxFiles: 3, roles: ['reference'] },
    video: { maxFiles: 1, roles: ['reference'], maxSeconds: 10 },
    audio: { maxFiles: 1, roles: ['reference'], maxSeconds: 10 },
  },
  outputs: ['video'],
};

export const FRAMES_MODEL: ModelManifest = {
  ...VIDEO_MODEL,
  id: 'made-up-frames',
  name: 'Made-up Start/End Video',
  inputLimits: { maxFiles: 2, image: { maxFiles: 2, roles: ['first_frame', 'last_frame'] } },
};

export const UPSCALE_MODEL: ModelManifest = {
  id: 'made-up-upscaler',
  name: 'Made-up Upscaler',
  category: 'image',
  version: 'v1',
  revision: 'test-1',
  backend: 'mlx',
  task: 'upscale',
  options: { aspectRatios: [], qualities: ['4x', '2x', '4K'], supportsReferenceImages: true },
  inputLimits: { maxFiles: 1, image: { maxFiles: 1, roles: ['reference'] } },
  outputs: ['image'],
};

export const modelKey = modelKeyOf;
export const sha256 = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

export interface RunnerTaskMessage {
  id: string;
  attempt: number;
  model: string;
  version: string;
  prompt: string;
  options: Record<string, unknown>;
  inputs: { index: number; type: string; role: string; mimeType: string; bytes: number; sha256: string; durationSeconds?: number }[];
  output: { type: string };
}

export class FakeRunner {
  token = '';
  sessionId = '';
  installationId = `install-${crypto.randomUUID()}`;

  constructor(private ctx: TestApp, readonly id: string, readonly clientId: string, public clientSecret: string, public models: ModelManifest[]) {}

  /** Register a runner for the signed-in user, sign in and open a session. */
  static async online(ctx: TestApp, api: TestClient, name: string, models: ModelManifest[] = [IMAGE_MODEL]): Promise<FakeRunner> {
    const added = await api.post('/api/runners', { name });
    if (added.status !== 201) throw new Error(`Adding ${name} failed: ${added.text}`);
    const runner = new FakeRunner(ctx, added.body.id, added.body.clientId, added.body.clientSecret, models);
    await runner.signIn();
    const opened = await runner.open();
    if (opened.status !== 200) throw new Error(`Session of ${name} failed: ${opened.text}`);
    return runner;
  }

  async requestToken(): Promise<Response> {
    return this.ctx.app.request('/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: this.clientId, client_secret: this.clientSecret }).toString(),
    });
  }

  async signIn(): Promise<void> {
    const response = await this.requestToken();
    const body = await response.json() as any;
    if (response.status !== 200) throw new Error(`Sign-in failed: ${JSON.stringify(body)}`);
    this.token = body.access_token;
  }

  async call(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<TestResponse> {
    const response = await this.ctx.app.request(`/api/runner/v1${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: text ? JSON.parse(text) : null };
  }

  async open(overrides: Record<string, unknown> = {}): Promise<TestResponse> {
    const opened = await this.call('POST', '/sessions', {
      protocol: 1,
      installationId: this.installationId,
      runnerVersion: '0.1.0',
      hardware: { platform: 'darwin-arm64', device: 'Test chip', memoryGb: 64 },
      slots: 1,
      models: this.models,
      ...overrides,
    });
    if (opened.status === 200) this.sessionId = opened.body.sessionId;
    return opened;
  }

  close = () => this.call('DELETE', `/sessions/${this.sessionId}`);

  heartbeat = (tasks: { id: string; attempt: number }[] = []) =>
    this.call('POST', `/sessions/${this.sessionId}/heartbeat`, { tasks: tasks.map(({ id, attempt }) => ({ id, attempt })) });

  /** Ask for a task, giving up after `waitMs`. */
  async claim(waitMs = 400): Promise<RunnerTaskMessage | null> {
    const response = await this.call('POST', '/tasks/claim', { sessionId: this.sessionId }, AbortSignal.timeout(waitMs));
    if (response.status === 204) return null;
    if (response.status !== 200) throw new Error(`Claim failed: ${response.status} ${response.text}`);
    return response.body;
  }

  async upload(task: { id: string; attempt: number }, bytes: Buffer, hash = sha256(bytes)): Promise<TestResponse> {
    const response = await this.ctx.app.request(`/api/runner/v1/tasks/${task.id}/outputs/0?attempt=${task.attempt}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${this.token}`, 'X-Content-SHA256': hash },
      body: new Uint8Array(bytes),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: text ? JSON.parse(text) : null };
  }

  complete = (task: { id: string; attempt: number }, seed = 7, size = { width: 64, height: 64 }) =>
    this.call('POST', `/tasks/${task.id}/complete`, { attempt: task.attempt, seed, ...size, stageSeconds: { denoise: 1 } });

  fail = (task: { id: string; attempt: number }, code = 'generation_failed', retryable = true) =>
    this.call('POST', `/tasks/${task.id}/fail`, { attempt: task.attempt, code, message: `Failed: ${code}`, retryable });

  async finish(task: { id: string; attempt: number }, bytes: Buffer, size?: { width: number; height: number }): Promise<void> {
    for (const response of [await this.upload(task, bytes), await this.complete(task, undefined, size)]) {
      if (response.status !== 204) throw new Error(`Finishing failed: ${response.status} ${response.text}`);
    }
  }
}
