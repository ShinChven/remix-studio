import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { adminOnly, authMiddleware, type JwtPayload } from '../auth/auth';
import { RunnerRequestError, type RunnerService } from '../runners/runner-service';

type Variables = { user: JwtPayload };

const nameSchema = z.object({ name: z.string().trim().min(1).max(100).regex(/^\P{Cc}*$/u) });
const cancelSchema = z.object({ jobIds: z.array(z.string().min(1)).min(1).max(10_000) });
const waitSchema = z.object({ waitMinutes: z.number().int().min(1).max(7 * 24 * 60) });

/** The Runners tab of Connected apps: the signed-in user's own machines. Admins also change the server-wide settings. */
export function createRunnersRouter(service: RunnerService) {
  const router = new Hono<{ Variables: Variables }>();
  const userId = (c: Context<{ Variables: Variables }>) => c.get('user').userId;

  router.onError((error, c) => {
    if (error instanceof RunnerRequestError) return c.json({ error: error.message }, error.status);
    if (error instanceof z.ZodError) return c.json({ error: error.issues[0].message, field: error.issues[0].path.join('.') }, 400);
    if (error instanceof SyntaxError) return c.json({ error: 'The body must be JSON' }, 400);
    console.error(`[${c.req.method} ${c.req.path}]`, error);
    return c.json({ error: 'The runner request failed' }, 500);
  });

  router.get('/api/runners', authMiddleware, async (c) => c.json(await service.overview(userId(c))));

  router.post('/api/runners', authMiddleware, async (c) => {
    const { name } = nameSchema.parse(await c.req.json());
    return c.json(await service.add(userId(c), name), 201);
  });

  router.put('/api/runners/settings', authMiddleware, async (c) => {
    await service.setWaitMinutes(userId(c), waitSchema.parse(await c.req.json()).waitMinutes);
    return c.json({ success: true });
  });

  router.get('/api/runners/jobs', authMiddleware, async (c) => {
    const statuses = await service.jobs.statuses(userId(c), { projectId: c.req.query('projectId') });
    return c.json({ jobs: Array.from(statuses.values()) });
  });

  router.post('/api/runners/jobs/cancel', authMiddleware, async (c) => {
    const { jobIds } = cancelSchema.parse(await c.req.json());
    return c.json({ cancelled: await service.jobs.cancelJobs(userId(c), jobIds) });
  });

  router.get('/api/runners/jobs/:jobId/logs', authMiddleware, async (c) =>
    c.json({ logs: await service.jobLogs(userId(c), c.req.param('jobId')) }));

  router.patch('/api/runners/:id', authMiddleware, async (c) => {
    await service.rename(userId(c), c.req.param('id'), nameSchema.parse(await c.req.json()).name);
    return c.json({ success: true });
  });

  router.post('/api/runners/:id/pause', authMiddleware, async (c) => {
    await service.pause(userId(c), c.req.param('id'));
    return c.json({ success: true });
  });

  router.post('/api/runners/:id/resume', authMiddleware, async (c) => {
    await service.resume(userId(c), c.req.param('id'));
    return c.json({ success: true });
  });

  router.post('/api/runners/:id/rotate-secret', authMiddleware, async (c) =>
    c.json(await service.rotateSecret(userId(c), c.req.param('id'))));

  router.delete('/api/runners/:id', authMiddleware, async (c) => {
    await service.remove(userId(c), c.req.param('id'));
    return c.json({ success: true });
  });

  router.get('/api/admin/runner-settings', authMiddleware, adminOnly, async (c) => c.json(await service.settings.get()));
  router.put('/api/admin/runner-settings', authMiddleware, adminOnly, async (c) => c.json(await service.updateSettings(await c.req.json())));

  return router;
}
