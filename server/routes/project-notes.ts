import { Hono } from 'hono';
import { authMiddleware, type JwtPayload } from '../auth/auth';
import type { IRepository } from '../db/repository';
import { ProjectNoteNotFoundError, ProjectNoteValidationError } from '../db/project-note-repository';
import type { ProjectEventPublisher } from '../live/project-live-hub';

type Variables = { user: JwtPayload };

function handleNoteError(c: any, error: unknown, logTag: string) {
  if (error instanceof ProjectNoteNotFoundError) {
    return c.json({ error: error.message, code: error.code }, 404);
  }
  if (error instanceof ProjectNoteValidationError) {
    return c.json({ error: error.message, code: error.code }, 400);
  }
  if ((error as any)?.code === 'project_not_found') {
    return c.json({ error: 'Project not found' }, 404);
  }
  console.error(`[${logTag}]`, error);
  return c.json({ error: 'Project note request failed' }, 500);
}

/** Mounted under `/api/projects/:id/notes` so `guardTrashedProjects` protects it automatically. */
export function createProjectNotesRouter(
  repository: IRepository,
  projectEvents?: ProjectEventPublisher,
) {
  const router = new Hono<{ Variables: Variables }>();

  router.get('/api/projects/:id/notes', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const q = c.req.query('q');
      const rawPinned = c.req.query('pinned');
      const pinned = rawPinned === 'true' ? true : rawPinned === 'false' ? false : undefined;
      const sort = c.req.query('sort') === 'created' ? 'created' : 'updated';
      const page = parseInt(c.req.query('page') || '1', 10) || 1;
      const limit = parseInt(c.req.query('limit') || '50', 10) || 50;

      const result = await repository.listProjectNotes(user.userId, projectId, { q, pinned, sort, page, limit });
      return c.json(result);
    } catch (error) {
      return handleNoteError(c, error, 'GET /api/projects/:id/notes');
    }
  });

  router.post('/api/projects/:id/notes', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const body = await c.req.json().catch(() => ({}));
      // REST API always stamps 'manual' regardless of request body.
      const note = await repository.createProjectNote(user.userId, projectId, {
        title: body?.title,
        content: body?.content,
        pinned: Boolean(body?.pinned),
        source: 'manual',
      });
      projectEvents?.notifyProjectChanged({ userId: user.userId, projectId, reason: 'notes.changed', itemId: note.id });
      return c.json(note, 201);
    } catch (error) {
      return handleNoteError(c, error, 'POST /api/projects/:id/notes');
    }
  });

  router.get('/api/projects/:id/notes/:noteId', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const noteId = c.req.param('noteId');
      const note = await repository.getProjectNote(user.userId, projectId, noteId);
      if (!note) return c.json({ error: 'Project note not found', code: 'note_not_found' }, 404);
      return c.json(note);
    } catch (error) {
      return handleNoteError(c, error, 'GET /api/projects/:id/notes/:noteId');
    }
  });

  router.patch('/api/projects/:id/notes/:noteId', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const noteId = c.req.param('noteId');
      const body = await c.req.json().catch(() => ({}));
      const note = await repository.updateProjectNote(user.userId, projectId, noteId, {
        title: body?.title,
        content: body?.content,
        pinned: body?.pinned,
        actorSource: 'manual',
      });
      projectEvents?.notifyProjectChanged({ userId: user.userId, projectId, reason: 'notes.changed', itemId: note.id });
      return c.json(note);
    } catch (error) {
      return handleNoteError(c, error, 'PATCH /api/projects/:id/notes/:noteId');
    }
  });

  router.post('/api/projects/:id/notes/:noteId/append', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const noteId = c.req.param('noteId');
      const body = await c.req.json().catch(() => ({}));
      const note = await repository.appendProjectNote(user.userId, projectId, noteId, {
        content: body?.content,
        separator: body?.separator,
        actorSource: 'manual',
      });
      projectEvents?.notifyProjectChanged({ userId: user.userId, projectId, reason: 'notes.changed', itemId: note.id });
      return c.json(note);
    } catch (error) {
      return handleNoteError(c, error, 'POST /api/projects/:id/notes/:noteId/append');
    }
  });

  router.delete('/api/projects/:id/notes/:noteId', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const projectId = c.req.param('id');
      const noteId = c.req.param('noteId');
      const deleted = await repository.deleteProjectNote(user.userId, projectId, noteId);
      if (!deleted) return c.json({ error: 'Project note not found', code: 'note_not_found' }, 404);
      projectEvents?.notifyProjectChanged({ userId: user.userId, projectId, reason: 'notes.changed', itemId: noteId });
      return c.json({ success: true });
    } catch (error) {
      return handleNoteError(c, error, 'DELETE /api/projects/:id/notes/:noteId');
    }
  });

  return router;
}
