// Load test for Remix Runner: 100 users with 5 simulated runners each, over real HTTP against a
// server process of its own. Checks that a new job starts within 2 seconds, that no job is lost,
// run twice or given to the wrong user, and that every runner is back within a minute of a restart.
//
//   npm run test:runner-load        (needs the services of docker-compose.test.yml)
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { signToken } from '../../server/auth/auth';
import { IMAGE_MODEL, modelKey, sha256, type RunnerTaskMessage } from '../support/fake-runner';
import { MOCK_PNG_BASE64 } from '../support/mock-provider.mjs';
import { assertTestTargets, loadTestEnv } from '../support/test-env';

const USERS = Number(process.env.LOAD_USERS ?? 100);
const RUNNERS_EACH = Number(process.env.LOAD_RUNNERS ?? 5);
const PORT = Number(process.env.LOAD_PORT ?? 3199);
const BASE = `http://127.0.0.1:${PORT}`;
const HEARTBEAT_MS = 20_000;
const MAX_START_MS = 2_000;
const MAX_RECONNECT_MS = 60_000;
const PNG = Buffer.from(MOCK_PNG_BASE64, 'base64');

const env = { ...loadTestEnv() };
for (const [key, value] of Object.entries(env)) process.env[key] = value;
assertTestTargets(env.TEST_DATABASE_URL, [env.TEST_S3_BUCKET]);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const problems: string[] = [];
const check = (ok: boolean, text: string) => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${text}`);
  if (!ok) problems.push(text);
};

async function pooled<T, R>(items: T[], size: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index], index);
    }
  }));
  return results;
}

// The server

let server: ChildProcess | null = null;

async function startServer() {
  server = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    env: {
      ...process.env, NODE_ENV: 'development', PORT: String(PORT), APP_URL: BASE, DATABASE_URL: env.TEST_DATABASE_URL,
      S3_BUCKET: env.TEST_S3_BUCKET, S3_EXPORT_BUCKET: `${env.TEST_S3_BUCKET}-exports`,
      DOTENV_CONFIG_PATH: 'tests/test.env',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  server.stderr!.on('data', (text) => process.env.LOAD_VERBOSE && process.stderr.write(text));
  for (let tries = 0; tries < 300; tries++) {
    if (server.exitCode !== null) throw new Error('The server stopped while starting. Set LOAD_VERBOSE=1 to see why');
    if (await fetch(`${BASE}/api/auth/me`).then(() => true, () => false)) return;
    await sleep(100);
  }
  throw new Error('The server did not start');
}

async function stopServer() {
  // A server ended by a signal has no exit code.
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const closed = new Promise((resolve) => server!.once('exit', resolve));
  server.kill('SIGTERM');
  const timer = setTimeout(() => server!.kill('SIGKILL'), 5_000);
  await closed;
  clearTimeout(timer);
}

const serverMemoryMb = () => Math.round(Number(execFileSync('ps', ['-o', 'rss=', '-p', String(server!.pid)]).toString()) / 1024);

// Users and runners

interface User { index: number; id: string; cookie: string; projects: string[] }
interface Start { user: number; sentAt: number }

const starts = new Map<string, Start>(); // prompt -> when its job was started
const startMs: number[] = [];
const seen = new Map<string, number>(); // task id and attempt -> times it was handed out
let wrongUser = 0;
let workMs = 0;
let stopping = false;

async function api(user: User, method: string, path: string, body?: unknown): Promise<any> {
  const response = await fetch(BASE + path, {
    method, headers: { Cookie: user.cookie, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

class LoadRunner {
  token = '';
  sessionId = '';
  held: RunnerTaskMessage | null = null;
  lastAnswer = 0;
  errors = 0;

  constructor(readonly user: User, readonly clientId: string, readonly clientSecret: string) {}

  private async send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    const binary = Buffer.isBuffer(body);
    for (let tries = 0; ; tries++) {
      try {
        const response = await fetch(`${BASE}${path}`, {
          method,
          headers: { Authorization: `Bearer ${this.token}`, ...(binary ? {} : { 'Content-Type': 'application/json' }), ...headers },
          body: body === undefined ? undefined : binary ? new Uint8Array(body) : JSON.stringify(body),
        });
        if (response.status < 500) {
          this.lastAnswer = Date.now();
          return response;
        }
      } catch { /* the server is away */ }
      if (stopping) throw new Error('stopped');
      this.errors++;
      // The same spread as the real runner.
      await sleep(1000 + Math.random() * (Math.min(30, 4 * 2 ** Math.min(tries, 5)) * 1000 - 1000));
    }
  }

  async connect() {
    const signedIn = await fetch(`${BASE}/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: this.clientId, client_secret: this.clientSecret }).toString(),
    });
    this.token = (await signedIn.json() as any).access_token;
    const opened = await this.send('POST', '/api/runner/v1/sessions', {
      protocol: 1, installationId: this.clientId, runnerVersion: '0.1.0',
      hardware: { platform: 'macos-arm64', device: 'Load test', memoryGb: 64 }, slots: 1, models: [IMAGE_MODEL],
    });
    if (opened.status !== 200) throw new Error(`Session: ${opened.status} ${await opened.text()}`);
    this.sessionId = (await opened.json() as any).sessionId;
  }

  async beat() {
    await sleep(Math.random() * HEARTBEAT_MS);
    while (!stopping) {
      const tasks = this.held ? [{ id: this.held.id, attempt: this.held.attempt }] : [];
      await this.send('POST', `/api/runner/v1/sessions/${this.sessionId}/heartbeat`, { tasks }).catch(() => {});
      await sleep(HEARTBEAT_MS);
    }
  }

  async work() {
    while (!stopping) {
      const response = await this.send('POST', '/api/runner/v1/tasks/claim', { sessionId: this.sessionId });
      if (response.status === 204) continue;
      if (response.status !== 200) throw new Error(`Claim: ${response.status} ${await response.text()}`);
      const task = await response.json() as RunnerTaskMessage;
      const start = starts.get(task.prompt);
      if (!start || start.user !== this.user.index) wrongUser++;
      else startMs.push(Date.now() - start.sentAt);
      const key = `${task.id}/${task.attempt}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
      this.held = task;
      await sleep(workMs);
      const path = `/api/runner/v1/tasks/${task.id}`;
      const saved = await this.send('PUT', `${path}/outputs/0?attempt=${task.attempt}`, PNG, { 'X-Content-SHA256': sha256(PNG) });
      const done = await this.send('POST', `${path}/complete`, { attempt: task.attempt, seed: 7, width: 64, height: 64, stageSeconds: {} });
      if (saved.status !== 204 || done.status !== 204) problems.push(`A finished task was refused: ${saved.status} ${done.status}`);
      this.held = null;
    }
  }
}

/** One project with `count` jobs, all with the same prompt. */
async function startJobs(user: User, providerId: string, count: number) {
  const id = crypto.randomUUID();
  const prompt = `boat ${id}`;
  await api(user, 'POST', '/api/projects', { id, name: 'Load', type: 'image' });
  await api(user, 'PUT', `/api/projects/${id}`, { providerId, modelConfigId: modelKey(IMAGE_MODEL), workflow: [{ id: crypto.randomUUID(), type: 'text', value: prompt }] });
  await api(user, 'POST', `/api/projects/${id}/jobs/generate`, { count, seed: 1 });
  user.projects.push(id);
  starts.set(prompt, { user: user.index, sentAt: Date.now() });
  await api(user, 'POST', `/api/projects/${id}/jobs/start`, { mode: 'allDrafts' });
}

const percentile = (values: number[], part: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * part))] ?? 0;

async function main() {
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: { ...process.env, DATABASE_URL: env.TEST_DATABASE_URL }, stdio: 'ignore' });
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: env.TEST_DATABASE_URL }) });
  await startServer();
  const users: User[] = Array.from({ length: USERS }, (_, index) => {
    const id = crypto.randomUUID();
    return { index, id, projects: [], cookie: `token=${signToken({ userId: id, email: `${id}@example.test`, role: 'user', sessionVersion: 0 })}` };
  });
  await prisma.user.createMany({ data: users.map((user) => ({ id: user.id, email: `${user.id}@example.test`, passwordHash: 'none', role: 'user', status: 'active' })) });
  try {
    const runners = (await pooled(users, 20, async (user) => {
      const own: LoadRunner[] = [];
      for (let n = 0; n < RUNNERS_EACH; n++) {
        const added = await api(user, 'POST', '/api/runners', { name: `Runner ${n}` });
        own.push(new LoadRunner(user, added.clientId, added.clientSecret));
      }
      return own;
    })).flat();
    await pooled(runners, 50, (runner) => runner.connect());
    const loops = runners.flatMap((runner) => [runner.beat(), runner.work()].map((loop) => loop.catch((error) => { if (!stopping) problems.push(String(error)); })));
    const providers = new Map((await prisma.provider.findMany({ where: { userId: { in: users.map((user) => user.id) }, type: 'RemixRunner' } })).map((p) => [p.userId, p.id]));
    const providerOf = (user: User) => providers.get(user.id)!;
    await sleep(1500);
    console.log(`${runners.length} runners of ${USERS} users online; server uses ${serverMemoryMb()} MB`);

    const saved = () => prisma.albumItem.count({ where: { projectId: { in: users.flatMap((user) => user.projects) } } });
    let expected = 0;
    /** Saving is limited to a few images at once, so a burst may take a while. Only a lost one never comes. */
    const allSaved = async (more: number) => {
      expected += more;
      const deadline = Date.now() + 180_000;
      let count = await saved();
      while (count < expected && Date.now() < deadline) {
        await sleep(250);
        count = await saved();
      }
      return count;
    };

    console.log('One new job for every user, all within 5 seconds, with every runner idle');
    await Promise.all(users.map(async (user) => { await sleep(Math.random() * 5000); await startJobs(user, providerOf(user), 1); }));
    check(await allSaved(USERS) === expected, `${USERS} images saved`);
    check(percentile(startMs, 1) < MAX_START_MS, `jobs started after ${percentile(startMs, 0.5)} ms (median), ${percentile(startMs, 1)} ms (slowest)`);

    console.log('Ten jobs for every user at once');
    workMs = 300;
    const burst = Date.now();
    await Promise.all(users.map((user) => startJobs(user, providerOf(user), 10)));
    check(await allSaved(USERS * 10) === expected, `${USERS * 10} images saved in ${((Date.now() - burst) / 1000).toFixed(1)} s`);

    console.log('The server restarts while every user has a job running');
    workMs = 8_000;
    await Promise.all(users.map((user) => startJobs(user, providerOf(user), 1)));
    for (let tries = 0; tries < 40 && runners.filter((runner) => runner.held).length < USERS; tries++) await sleep(100);
    const running = runners.filter((runner) => runner.held).length;
    await stopServer();
    await startServer();
    const up = Date.now();
    while (runners.some((runner) => runner.lastAnswer < up) && Date.now() - up < MAX_RECONNECT_MS + 5_000) await sleep(100);
    const away = runners.filter((runner) => runner.lastAnswer < up).length;
    check(away === 0 && Date.now() - up < MAX_RECONNECT_MS, `all runners back after ${((Date.now() - up) / 1000).toFixed(1)} s${away ? `, except ${away}` : ''}`);
    check(await allSaved(USERS) === expected, `${running} jobs were running, and all of them finished`);

    const ids = users.map((user) => user.id);
    const tasks = await prisma.runnerTask.count({ where: { userId: { in: ids }, attempt: { gt: 1 } } });
    check(wrongUser === 0, 'no job went to another user\'s runner');
    check([...seen.values()].every((times) => times === 1) && tasks === 0, `no job ran twice (${seen.size} handed out, ${tasks} repeated)`);
    check(seen.size === expected, `${seen.size} jobs handed out, ${expected} started`);
    console.log(`Server uses ${serverMemoryMb()} MB`);
    stopping = true;
    await stopServer();
    await Promise.race([Promise.all(loops), sleep(2000)]);
  } finally {
    stopping = true;
    await stopServer();
    await prisma.user.deleteMany({ where: { id: { in: users.map((user) => user.id) } } });
    await prisma.$disconnect();
  }
  console.log(problems.length ? `FAILED:\n${[...new Set(problems)].slice(0, 20).join('\n')}` : 'Passed');
  process.exit(problems.length ? 1 : 0);
}

await main();
