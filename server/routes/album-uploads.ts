import crypto from 'crypto';
import type { PrismaClient } from '@prisma/client';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { authMiddleware, type JwtPayload } from '../auth/auth';
import type { UserRepository } from '../auth/user-repository';
import type { IRepository } from '../db/repository';
import type { ProjectEventPublisher } from '../live/project-live-hub';
import type { UltraHdrQueue } from '../queue/ultra-hdr-queue';
import { basenameFromKey } from '../services/album-rename';
import { convertHeifToJpeg, HeifConvertError, isHeifImage } from '../services/heif-convert';
import { albumFormatForKey, albumUploadKind, aspectRatioLabel, prepareUploadedImage, uniqueUploadFilename, uploadFilenameBase } from '../services/album-upload';
import {
  detectMediaType,
  estimateStoredBytes,
  ingestMedia,
  MEDIA_SIZE_LIMIT_BYTES,
  MEDIA_SNIFF_BYTES,
  mediaExtension,
} from '../services/media-ingest';
import type { S3Storage } from '../storage/s3-storage';
import { formatError } from '../utils/error-handler';
import { checkStorageLimit } from '../utils/storage-check';
import { stripToKey } from '../utils/storage-keys';
import { probeVideo } from '../utils/video-utils';
import type { AlbumItem } from '../../src/types';

type Variables = { user: JwtPayload };

/** The largest file any album takes (video), plus room for the multipart envelope. */
const MAX_BODY_BYTES = MEDIA_SIZE_LIMIT_BYTES.video + 1024 * 1024;

const KIND_LABEL = { image: 'an image', video: 'a video', audio: 'an audio file' } as const;

export interface AlbumUploadDependencies {
  prisma: PrismaClient;
  storage: S3Storage;
  exportStorage: S3Storage;
  repository: IRepository;
  userRepository: UserRepository;
  ultraHdrQueue?: UltraHdrQueue;
  projectEvents?: ProjectEventPublisher;
}

/**
 * Adds a file from the user's own device to a project's album: an image to an
 * image album, a video to a video album, audio to an audio album. The file is
 * stored with the same thumbnail and optimized copies a generated one gets,
 * and an image is queued for an Ultra HDR gain map when the project makes
 * them for new images.
 */
export function createAlbumUploadRouter(deps: AlbumUploadDependencies) {
  const { prisma, storage, exportStorage, repository, userRepository, ultraHdrQueue, projectEvents } = deps;
  const router = new Hono<{ Variables: Variables }>();

  router.post(
    '/api/projects/:projectId/album/uploads',
    authMiddleware,
    bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ error: 'File too large (max 200MB)' }, 413) }),
    async (c) => {
      try {
        const user = c.get('user') as JwtPayload;
        const projectId = c.req.param('projectId');
        const project = await prisma.project.findFirst({
          where: { id: projectId, userId: user.userId, deletedAt: null },
          select: { id: true, type: true, format: true },
        });
        if (!project) return c.json({ error: 'Project not found' }, 404);

        const accepted = albumUploadKind(project);
        if (!accepted) return c.json({ error: 'A text album does not take files' }, 400);

        const body = await c.req.parseBody();
        const file = body.file;
        if (!(file instanceof File)) return c.json({ error: 'No file' }, 400);

        let buffer: Buffer = Buffer.from(await file.arrayBuffer());
        if (buffer.length === 0) return c.json({ error: 'The file is empty' }, 400);

        // HEIC photos are stored as JPEGs, which everything downstream reads.
        let declaredType = file.type;
        if (isHeifImage(buffer.subarray(0, MEDIA_SNIFF_BYTES))) {
          if (accepted !== 'image') {
            return c.json({ error: `This album takes ${KIND_LABEL[accepted]}; "${file.name}" is ${KIND_LABEL.image}` }, 415);
          }
          if (buffer.length > MEDIA_SIZE_LIMIT_BYTES.image) {
            return c.json({ error: `"${file.name}" is too large (max ${Math.round(MEDIA_SIZE_LIMIT_BYTES.image / (1024 * 1024))}MB)` }, 413);
          }
          try {
            buffer = await convertHeifToJpeg(buffer);
          } catch (e) {
            if (e instanceof HeifConvertError) return c.json({ error: `"${file.name}": ${e.message}` }, 415);
            throw e;
          }
          declaredType = 'image/jpeg';
        }

        const detected = detectMediaType(buffer.subarray(0, MEDIA_SNIFF_BYTES), declaredType);
        if (!detected) {
          return c.json({ error: `"${file.name}" is not a supported file type` }, 415);
        }
        if (detected.kind !== accepted) {
          return c.json({ error: `This album takes ${KIND_LABEL[accepted]}; "${file.name}" is ${KIND_LABEL[detected.kind]}` }, 415);
        }
        const limit = MEDIA_SIZE_LIMIT_BYTES[accepted];
        if (buffer.length > limit) {
          return c.json({ error: `"${file.name}" is too large (max ${Math.round(limit / (1024 * 1024))}MB)` }, 413);
        }

        let aspectRatio: string | undefined;
        let duration: number | undefined;
        if (accepted === 'image') {
          const prepared = await prepareUploadedImage(buffer, detected.mimeType);
          buffer = prepared.buffer;
          if (prepared.width && prepared.height) aspectRatio = aspectRatioLabel(prepared.width, prepared.height);
        } else if (accepted === 'video') {
          const probe = await probeVideo(buffer);
          duration = probe.durationSeconds;
          if (probe.width && probe.height) aspectRatio = aspectRatioLabel(probe.width, probe.height);
        }

        const estimatedSize = estimateStoredBytes(accepted, buffer.length);
        const quota = await checkStorageLimit(user.userId, estimatedSize, userRepository, storage, exportStorage, repository);
        if (!quota.allowed) {
          const mb = (value: number) => (value / (1024 * 1024)).toFixed(1);
          return c.json({ error: `Storage limit exceeded. Remaining: ${mb(Math.max(0, quota.limit - quota.currentUsage))}MB. Required: ~${mb(estimatedSize)}MB.` }, 403);
        }

        // Stored under the device's file name, so downloads and exports keep it.
        const ext = mediaExtension(accepted, detected.mimeType);
        const folder = `${user.userId}/${project.id.replace(/[^a-zA-Z0-9-_]/g, '_')}/`;
        const existing = await prisma.albumItem.findMany({ where: { projectId: project.id, userId: user.userId }, select: { imageUrl: true } });
        const takenNames = new Set(existing.map((row) => basenameFromKey(stripToKey(row.imageUrl ?? undefined, storage.getBucketName())).toLowerCase()));
        const filename = await uniqueUploadFilename(uploadFilenameBase(file.name), ext, takenNames, async (name) => !(await storage.exists(`${folder}${name}`)));
        const key = `${folder}${filename}`;
        const ingested = await ingestMedia(storage, { kind: accepted, key, ext, mimeType: detected.mimeType, buffer });
        const [optimizedSize, thumbnailSize] = await Promise.all([
          ingested.optimizedKey ? storage.getSize(ingested.optimizedKey).catch(() => undefined) : undefined,
          ingested.thumbnailKey ? storage.getSize(ingested.thumbnailKey).catch(() => undefined) : undefined,
        ]);

        // No job and no prompt: the repository stores both as null.
        const item = {
          id: crypto.randomUUID(),
          imageUrl: ingested.key,
          thumbnailUrl: ingested.thumbnailKey,
          optimizedUrl: ingested.optimizedKey,
          format: (albumFormatForKey(ingested.key) ?? undefined) as AlbumItem['format'],
          aspectRatio,
          duration,
          size: ingested.size,
          optimizedSize,
          thumbnailSize,
          createdAt: Date.now(),
        } as AlbumItem;
        await repository.addAlbumItem(user.userId, project.id, item);

        if (accepted === 'image' && ultraHdrQueue) {
          void ultraHdrQueue.maybeEnqueueAutoForAlbumItem(user.userId, project.id, item.id);
        }
        projectEvents?.notifyProjectChanged({ userId: user.userId, projectId: project.id, reason: 'album.changed', itemId: item.id });

        return c.json({ id: item.id, kind: accepted }, 201);
      } catch (e) {
        console.error('[POST /api/projects/:projectId/album/uploads]', e);
        return c.json({ error: formatError(e, 'Failed to upload the file') }, 500);
      }
    },
  );

  return router;
}
