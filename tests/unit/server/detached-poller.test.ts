import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { DetachedPoller } from '../../../server/queue/detached-poller';
import { Semaphore } from '../../../server/utils/concurrency';

const checkStatus = vi.hoisted(() => vi.fn());
vi.mock('../../../server/generators/build-video-generator', () => ({ buildVideoGenerator: () => ({ checkStatus }) }));

/** Lets everything that can run now finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/** Calls that stay open until the test ends them, by job. */
function openCalls() {
  const open = new Map<string, () => void>();
  let peak = 0;
  return {
    open,
    get peak() { return peak; },
    start: (id: string) => new Promise<void>((resolve) => {
      open.set(id, () => { open.delete(id); resolve(); });
      peak = Math.max(peak, open.size);
    }),
  };
}

function setup(ids: string[]) {
  const jobs = new Map(ids.map((id) => [id, { id, userId: 'user', projectId: 'project', providerId: 'provider', status: 'processing', taskId: `task-${id}`, project: { type: 'video' } }]));
  const saves = openCalls();
  const finalized: string[] = [];
  const poller = new DetachedPoller(
    {
      job: {
        findMany: async () => [...jobs.values()].filter((job) => job.status === 'processing').map((job) => ({ ...job })),
        findUnique: async ({ where }: any) => jobs.get(where.id) ?? null,
      },
    } as any,
    { getProvider: async () => ({ id: 'provider', type: 'Grok' }), getDecryptedApiKey: async () => 'key' } as any,
    { updateJob: async (_user: string, _project: string, id: string, updates: object) => { Object.assign(jobs.get(id)!, updates); } } as any,
    {} as any,
    { processCompletedVideo: async ({ job }: any) => { await saves.start(job.id); jobs.get(job.id)!.status = 'completed'; } } as any,
  );
  poller.setOnJobFinalize((_provider, id) => finalized.push(id));
  return { poller, saves, finalized, jobs };
}

const done = { status: 'completed', videoBytes: Buffer.from('video') };
const running = { status: 'processing' };

beforeEach(() => { checkStatus.mockReset(); });
afterEach(() => { vi.restoreAllMocks(); });

test('one slow save does not hold up the jobs behind it, and two are saved at once at most', async () => {
  checkStatus.mockResolvedValue(done);
  const { poller, saves, finalized } = setup(['a', 'b', 'c', 'd', 'e']);
  const cycle = poller.pollDetachedTasks();
  await settle();
  expect([...saves.open.keys()]).toEqual(['a', 'b']);

  // "a" never finishes here; the rest get through the other slot.
  for (const id of ['b', 'c', 'd', 'e']) {
    expect([...saves.open.keys()]).toContain(id);
    saves.open.get(id)!();
    await settle();
  }
  expect(finalized).toEqual(['b', 'c', 'd', 'e']);
  expect(saves.peak).toBe(2);

  saves.open.get('a')!();
  await cycle;
  expect(finalized).toEqual(['b', 'c', 'd', 'e', 'a']);
});

test('four jobs are checked at once at most', async () => {
  const checks = openCalls();
  checkStatus.mockImplementation(async (taskId: string) => { await checks.start(taskId); return running; });
  const { poller } = setup(Array.from({ length: 9 }, (_, index) => `job-${index}`));
  const cycle = poller.pollDetachedTasks();
  await settle();
  while (checks.open.size > 0) {
    [...checks.open.values()].forEach((end) => end());
    await settle();
  }
  await cycle;
  expect(checkStatus).toHaveBeenCalledTimes(9);
  expect(checks.peak).toBe(4);
});

test('the next cycle runs while a result is being saved, and leaves that job alone', async () => {
  checkStatus.mockImplementation(async (taskId: string) => taskId === 'task-a' ? done : running);
  const { poller, saves, finalized } = setup(['a', 'b']);
  const first = poller.pollDetachedTasks();
  await settle();
  await poller.pollDetachedTasks();
  expect(checkStatus.mock.calls.map(([taskId]) => taskId)).toEqual(['task-a', 'task-b', 'task-b']);

  saves.open.get('a')!();
  await first;
  expect(finalized).toEqual(['a']);
});

test('a failed check or save affects its own job only, and gives its save slot back', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  checkStatus.mockImplementation(async (taskId: string) => {
    if (taskId === 'task-a') throw new Error('provider unreachable');
    return done;
  });
  const { poller, finalized, jobs } = setup(['a', 'b', 'c', 'd']);
  (poller as any).videoProcessor.processCompletedVideo = async ({ job }: any) => {
    if (job.id !== 'd') throw new Error('disk full');
    jobs.get(job.id)!.status = 'completed';
  };
  await poller.pollDetachedTasks();
  expect(finalized).toEqual(['d']);
  // The jobs that failed are still in flight, so the next cycle tries them again.
  checkStatus.mockClear();
  await poller.pollDetachedTasks();
  expect(checkStatus.mock.calls.map(([taskId]) => taskId)).toEqual(['task-a', 'task-b', 'task-c']);
});

test('Semaphore hands slots on in the order they were asked for', async () => {
  const slots = new Semaphore(1);
  const order: string[] = [];
  const first = await slots.acquire();
  const second = slots.acquire().then((release) => { order.push('second'); return release; });
  const third = slots.acquire().then((release) => { order.push('third'); return release; });
  await settle();
  expect(order).toEqual([]);
  first();
  await settle();
  expect(order).toEqual(['second']);
  (await second)();
  (await third)();
  await expect(slots.acquire()).resolves.toBeTypeOf('function');
});
