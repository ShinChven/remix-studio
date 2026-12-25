import { Hono } from 'hono';
import type { IRepository } from '../db/repository';
import type { UserRepository } from '../auth/user-repository';
import type { S3Storage } from '../storage/s3-storage';
import {
  findAlbumWatermarkSource,
  findLibraryWatermarkSource,
  QuickWatermarkError,
  renderQuickWatermark,
  verifyWatermarkDownloadToken,
} from '../services/quick-watermark';

export interface WatermarkDownloadDependencies {
  repository: IRepository;
  userRepository: UserRepository;
  storage: S3Storage;
}

/**
 * Serves a single watermarked JPEG for a short-lived signed link minted by the
 * `watermark_image` MCP/assistant tool. Nothing is written to storage; the
 * signed token in the URL is the only credential so an agent's shell (`curl`)
 * or browser can download the file directly without a Bearer header.
 */
export function createWatermarkDownloadRouter(deps: WatermarkDownloadDependencies) {
  const { repository, userRepository, storage } = deps;
  const router = new Hono();

  router.get('/api/watermarked-download', async (c) => {
    try {
      const payload = verifyWatermarkDownloadToken(c.req.query('token'));
      const user = await userRepository.findById(payload.userId);
      if (!user) {
        c.header('Cache-Control', 'no-store');
        return c.json({ error: 'User not found' }, 401);
      }
      if (user.status === 'disabled') {
        c.header('Cache-Control', 'no-store');
        return c.json({ error: 'This account has been disabled' }, 403);
      }

      const source = payload.target.kind === 'album'
        ? await findAlbumWatermarkSource(repository, storage, payload.userId, payload.target.projectId, payload.target.itemId)
        : await findLibraryWatermarkSource(repository, storage, payload.userId, payload.target.libraryId, payload.target.itemId);

      return await renderQuickWatermark(
        source,
        {
          version: payload.version,
          watermarkSettings: payload.watermarkSettings,
          ...(payload.maxDimension !== undefined ? { maxDimension: payload.maxDimension } : {}),
        },
        storage,
      );
    } catch (e) {
      c.header('Cache-Control', 'no-store');
      if (e instanceof QuickWatermarkError) return c.json({ error: e.message }, e.status);
      console.error('[GET /api/watermarked-download]', e);
      return c.json({ error: 'Failed to watermark image' }, 500);
    }
  });

  return router;
}
