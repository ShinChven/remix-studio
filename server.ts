import 'dotenv/config';
import { Hono } from 'hono';
import { serve, getRequestListener } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { createServer as createViteServer } from 'vite';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import fs from 'fs';
import path from 'path';
import http from 'http';
import crypto from 'crypto';
import { PrismaRepository } from './server/db/prisma-repository';
import { S3Storage } from './server/storage/s3-storage';
import { UserRepository } from './server/auth/user-repository';
import { hashPassword, JwtPayload, authMiddleware, configureAuth } from './server/auth/auth';
import { createAuthRouter } from './server/routes/auth';
import { createLibraryRouter } from './server/routes/libraries';
import { createProjectRouter } from './server/routes/projects';
import { createImageRouter } from './server/routes/images';
import { createVideoRouter } from './server/routes/videos';
import { createAudioRouter } from './server/routes/audios';
import { createProviderRouter } from './server/routes/providers';
import { createComfyUIRouter } from './server/routes/comfyui';
import { createCivitaiRouter } from './server/routes/civitai';
import { createGenerateRouter } from './server/routes/generate';
import { createTrashRouter } from './server/routes/trash';
import { createCampaignsRouter } from './server/routes/campaigns';
import { createPostsRouter } from './server/routes/posts';
import { ProviderRepository } from './server/db/provider-repository';
import { ProjectRepository } from './server/db/project-repository';
import { createStorageRouter } from './server/routes/storage-router';
import { createOAuthRouter } from './server/routes/oauth';
import { createSocialRouter } from './server/routes/social';
import { createReleaseRouter } from './server/routes/releases';
import { createProductsRouter } from './server/routes/products';
import { createMcpRouter } from './server/mcp/mcp-server';
import { createStagedUploadRouter } from './server/routes/staged-uploads';
import { cleanupExpiredStagedUploads } from './server/services/staged-uploads';
import { cleanupExpiredProviderUploads } from './server/services/provider-upload-cache';
import { createAssistantRouter } from './server/routes/assistant';
import { AssistantRepository } from './server/db/assistant-repository';
import { AssistantRunner } from './server/assistant/assistant-runner';
import { MultiAgentOrchestrator } from './server/assistant/multi-agent-orchestrator';
import { QueueManager } from './server/queue/queue-manager';
import { ExportManager } from './server/queue/export-manager';
import { DeliveryManager } from './server/queue/delivery-manager';
import { ProjectImportManager } from './server/queue/project-import-manager';
import { PostManager } from './server/queue/post-manager';
import { MediaProcessingPoller } from './server/queue/media-processing-poller';
import { ImageProcessor } from './server/queue/image-processor';
import { TextProcessor } from './server/queue/text-processor';
import { VideoProcessor } from './server/queue/video-processor';
import { AudioProcessor } from './server/queue/audio-processor';
import { DetachedPoller } from './server/queue/detached-poller';
import { ComfyUIRunner } from './server/queue/comfyui-runner';
import { ProjectLiveHub } from './server/live/project-live-hub';
import { ProjectCompletionNotifier } from './server/live/project-completion-notifier';
import { BatchCompletionWatcher } from './server/live/batch-completion-watcher';
import { AssistantTurnHub, TurnAlreadyRunningError } from './server/assistant/assistant-turn-hub';
import { UserLiveHub } from './server/live/user-live-hub';
import { liveOriginMiddleware } from './server/live/live-origin';
import { PushService } from './server/services/push/push-service';
import { createPushRouter } from './server/routes/push';
import { createAutoTagRouter } from './server/routes/auto-tag';
import { AutoTagQueue } from './server/services/auto-tag/queue';
import { MediaCatalog } from './server/media-share/catalog';
import { MediaDeviceAuth } from './server/media-share/device-auth';
import { createMediaRouter } from './server/media-share/media-router';
import { createWebDavRouter } from './server/media-share/webdav-router';
import { createTvAppRouter } from './server/media-share/tv-app';
import { DlnaService, dlnaOptionsFromEnv } from './server/media-share/dlna/dlna-service';

const DATA_DIR = path.join(process.cwd(), 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR);

function parseBooleanEnv(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

const memMb = (b: number) => +(b / 1024 / 1024).toFixed(1);

// ========== Production secret guard ==========
if (process.env.NODE_ENV === 'production') {
  const required = ['JWT_SECRET', 'DATABASE_URL', 'PROVIDER_ENCRYPTION_KEY'];
  for (const key of required) {
    if (!process.env[key]) throw new Error(`Missing required environment variable: ${key}`);
  }
}

async function startServer() {
  const autoCreateBuckets = parseBooleanEnv(process.env.S3_AUTO_CREATE_BUCKET, true);
  const port = Number(process.env.PORT || 3000);
  if (Number.isNaN(port) || port <= 0) {
    throw new Error(`Invalid PORT value: ${process.env.PORT}`);
  }

  // === PostgreSQL via Prisma ===
  const connectionString = process.env.DATABASE_URL!;
  const pool = new Pool({ connectionString });
  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter });
  await prisma.$connect();
  console.log('Connected to PostgreSQL via Prisma');

  const repository = new PrismaRepository(prisma);
  await repository.autoImportJson(DATA_DIR);

  const userRepository = new UserRepository(prisma);
  configureAuth(userRepository);
  const providerRepository = new ProviderRepository(prisma);
  const projectRepository = new ProjectRepository(prisma);
  const projectLiveHub = new ProjectLiveHub(repository, userRepository);
  // Per-user change feed for list and detail pages (projects, libraries,
  // campaigns, posts).
  const liveEvents = new UserLiveHub(userRepository);
  const pushService = new PushService(prisma);
  // Forwards every event to the open project views and the user's change
  // feed, and pushes a notification when a project's queue drains.
  const projectCompletionNotifier = new ProjectCompletionNotifier({
    notifyProjectChanged(event) {
      projectLiveHub.notifyProjectChanged(event);
      liveEvents.notifyProjectChanged(event);
    },
  }, prisma, pushService);
  const batchWatcher = new BatchCompletionWatcher(projectCompletionNotifier, prisma, liveEvents);
  const projectEvents = batchWatcher;

  const storage = new S3Storage({
    endpoint: process.env.S3_ENDPOINT,
    region: process.env.AWS_REGION || 'us-east-1',
    accessKeyId: process.env.S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
    bucket: process.env.S3_BUCKET || 'remix-studio',
    publicEndpoint: process.env.S3_PUBLIC_ENDPOINT,
    publicCustomDomain: parseBooleanEnv(process.env.S3_PUBLIC_CUSTOM_DOMAIN, false),
  });
  await storage.ensureBucket(autoCreateBuckets);

  const exportStorage = new S3Storage({
    endpoint: process.env.S3_ENDPOINT,
    region: process.env.AWS_REGION || 'us-east-1',
    accessKeyId: process.env.S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
    bucket: process.env.S3_EXPORT_BUCKET || `${process.env.S3_BUCKET || 'remix-studio'}-exports`,
    publicEndpoint: process.env.S3_EXPORT_PUBLIC_ENDPOINT || process.env.S3_PUBLIC_ENDPOINT,
    publicCustomDomain: process.env.S3_EXPORT_PUBLIC_CUSTOM_DOMAIN !== undefined
      ? parseBooleanEnv(process.env.S3_EXPORT_PUBLIC_CUSTOM_DOMAIN, false)
      : parseBooleanEnv(process.env.S3_PUBLIC_CUSTOM_DOMAIN, false),
  });
  await exportStorage.ensureBucket(autoCreateBuckets);

  const imageProcessor = new ImageProcessor(projectRepository, storage, userRepository, exportStorage, projectEvents);
  const textProcessor = new TextProcessor(projectRepository, projectEvents);
  const videoProcessor = new VideoProcessor(projectRepository, storage, userRepository, exportStorage, projectEvents);
  const audioProcessor = new AudioProcessor(projectRepository, storage, userRepository, exportStorage, projectEvents);
  const detachedPoller = new DetachedPoller(prisma, providerRepository, projectRepository, imageProcessor, videoProcessor, projectEvents, audioProcessor);
  const queueManager = new QueueManager(prisma, providerRepository, projectRepository, storage, imageProcessor, textProcessor, videoProcessor, audioProcessor, detachedPoller, projectEvents);
  const comfyUIRunner = new ComfyUIRunner(projectRepository, storage, imageProcessor, videoProcessor, projectEvents);
  queueManager.setComfyRunner(comfyUIRunner);
  comfyUIRunner.start();
  // Release the QueueManager concurrency slot when DetachedPoller finalizes a job.
  // Without this, async providers (e.g. KlingAI) would hold their slots forever.
  detachedPoller.setOnJobFinalize((providerId, jobId) => queueManager.releaseSlot(providerId, jobId));
  // Reconcile in-memory slot tracking against the DB after each poll cycle so
  // out-of-band job deletions (workflow replace, project cascade) don't leak slots.
  detachedPoller.setOnPollCycleComplete(async () => {
    await queueManager.reconcileSlots();
    // Also heal any 'processing' rows that lost their taskId (typically via a
    // stale client overwrite) so they don't hold a slot until the next restart.
    await queueManager.healStuckProcessingJobs();
  });
  const exportManager = new ExportManager(repository, storage, exportStorage, userRepository);
  const deliveryManager = new DeliveryManager(repository, exportStorage, prisma, storage);
  const projectImportManager = new ProjectImportManager(repository, storage, exportStorage, userRepository, projectEvents);
  const postManager = new PostManager(prisma, storage, liveEvents);
  const mediaProcessingPoller = new MediaProcessingPoller(prisma, storage, liveEvents);

  // Start background workers
  exportManager.startWorkerLoop();
  deliveryManager.startWorkerLoop();
  projectImportManager.startWorkerLoop();
  postManager.start();
  mediaProcessingPoller.start();

  let queueRecoveryStarted = false;
  const startQueueRecovery = () => {
    if (queueRecoveryStarted) return;
    queueRecoveryStarted = true;
    queueManager.recoverTasks().catch((error) => {
      console.error('[QueueManager] Task recovery failed:', error);
    });
  };

  // Purge expired refresh token sessions every hour
  const SESSION_CLEANUP_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
  const runSessionCleanup = async () => {
    try {
      const deleted = await userRepository.cleanExpiredSessions();
      if (deleted > 0) console.log(`[SessionCleanup] Removed ${deleted} expired session(s).`);
    } catch (e) {
      console.error('[SessionCleanup] Failed to clean expired sessions:', e);
    }
  };
  runSessionCleanup(); // run once immediately on startup
  setInterval(runSessionCleanup, SESSION_CLEANUP_INTERVAL_MS);

  // Delete staged MCP uploads that expired or whose upload URL lapsed unused.
  const STAGED_UPLOAD_CLEANUP_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
  const runStagedUploadCleanup = async () => {
    try {
      const deleted = await cleanupExpiredStagedUploads(prisma, storage);
      if (deleted > 0) console.log(`[StagedUploads] Removed ${deleted} expired upload(s).`);
    } catch (e) {
      console.error('[StagedUploads] Failed to clean up expired uploads:', e);
    }
    try {
      const deleted = await cleanupExpiredProviderUploads(prisma);
      if (deleted > 0) console.log(`[UploadCache] Removed ${deleted} expired provider upload(s).`);
    } catch (e) {
      console.error('[UploadCache] Failed to clean up expired provider uploads:', e);
    }
  };
  runStagedUploadCleanup();
  setInterval(runStagedUploadCleanup, STAGED_UPLOAD_CLEANUP_INTERVAL_MS);

  // Periodic memory snapshot to distinguish heap leak vs native (Sharp/ffmpeg) growth.
  const MEMORY_LOG_INTERVAL_MS = 30 * 1000;
  setInterval(() => {
    const m = process.memoryUsage();
    console.log(
      `[mem] rss=${memMb(m.rss)}MB heap=${memMb(m.heapUsed)}/${memMb(m.heapTotal)}MB ext=${memMb(m.external)}MB`
    );
  }, MEMORY_LOG_INTERVAL_MS);

  // === Auto-provision default admin ===
  const defaultAdminEmail = process.env.DEFAULT_ADMIN_EMAIL;
  const defaultAdminPassword = process.env.DEFAULT_ADMIN_PASSWORD;
  if (defaultAdminEmail) {
    const existing = await userRepository.findByEmail(defaultAdminEmail);
    if (!existing) {
      const passwordHash = defaultAdminPassword ? await hashPassword(defaultAdminPassword) : null;
      await userRepository.createUser({
        pk: 'USER',
        sk: crypto.randomUUID(),
        email: defaultAdminEmail,
        passwordHash,
        role: 'admin',
        status: 'active',
        createdAt: Date.now(),
      });
      console.log(`Auto-provisioned default admin user: ${defaultAdminEmail}${defaultAdminPassword ? '' : ' (no password, use OAuth to sign in)'}`);
    }
  }

  // === Hono app ===
  type Variables = { user: JwtPayload };
  const app = new Hono<{ Variables: Variables }>();

  // Tags live events with the browser tab whose request caused them.
  app.use('/api/*', liveOriginMiddleware);

  app.get('/healthz', (c) => c.json({ ok: true }));
  app.get('/readyz', async (c) => {
    try {
      await prisma.$queryRawUnsafe('SELECT 1');
      return c.json({ ok: true });
    } catch (error) {
      console.error('[GET /readyz]', error);
      return c.json({ ok: false }, 503);
    }
  });

  app.get('/api/internal/memory', (c) => {
    const m = process.memoryUsage();
    return c.json({
      rss: memMb(m.rss),
      heapUsed: memMb(m.heapUsed),
      heapTotal: memMb(m.heapTotal),
      external: memMb(m.external),
      arrayBuffers: memMb(m.arrayBuffers),
      uptimeSec: Math.round(process.uptime()),
      unit: 'MB',
    });
  });

  // Mount routers
  app.route('/', createAuthRouter(userRepository));
  app.route('/', createLibraryRouter(repository, storage, userRepository, exportStorage, exportManager, liveEvents, projectEvents));
  app.route('/', createProjectRouter(repository, userRepository, storage, exportStorage, queueManager, exportManager, deliveryManager, projectImportManager, prisma, providerRepository, projectEvents, liveEvents));
  app.route('/', createImageRouter(storage, exportStorage, repository, userRepository));
  app.route('/', createVideoRouter(storage, exportStorage, repository, userRepository));
  app.route('/', createAudioRouter(storage, exportStorage, repository, userRepository));
  app.route('/', createProviderRouter(providerRepository));
  app.route('/', createComfyUIRouter());
  app.route('/', createCivitaiRouter(providerRepository));
  app.route('/', createGenerateRouter(providerRepository));
  app.route('/', createTrashRouter(repository, storage, projectEvents, liveEvents));
  app.route('/', createStorageRouter(repository, userRepository, storage, exportStorage));
  app.route('/', createCampaignsRouter(prisma, storage, liveEvents));
  app.route('/', createPostsRouter(prisma, postManager, providerRepository, storage, exportStorage, repository, userRepository, liveEvents));
  app.route('/', createOAuthRouter(prisma));
  app.route('/', createSocialRouter(prisma));
  app.route('/', createReleaseRouter(prisma));
  app.route('/', createProductsRouter(prisma, deliveryManager));
  app.route('/', createPushRouter(pushService));
  const autoTagQueue = new AutoTagQueue({ prisma, repository, storage, projectEvents, liveEvents });
  app.route('/', createAutoTagRouter(prisma, repository, autoTagQueue));

  // === Media sharing: TV mode, WebDAV and DLNA ===
  const mediaCatalog = new MediaCatalog(prisma);
  const mediaDeviceAuth = new MediaDeviceAuth(prisma);
  const appVersion = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf-8')).version as string;
  const dlnaService = new DlnaService(prisma, mediaCatalog, mediaDeviceAuth, storage, dlnaOptionsFromEnv(process.env, appVersion));
  app.route('/', createMediaRouter(prisma, mediaCatalog, mediaDeviceAuth, storage, dlnaService));
  app.route('/', createWebDavRouter(mediaCatalog, mediaDeviceAuth, storage));
  app.route('/', createTvAppRouter());
  // Shared by the external MCP transport and the in-app assistant so both
  // expose exactly the same tools.
  const toolDeps = {
    repository,
    userRepository,
    prisma,
    providerRepository,
    storage,
    exportStorage,
    exportManager,
    queueManager,
    projectEvents,
    liveEvents,
  };
  app.route('/', createMcpRouter(prisma, toolDeps));
  app.route('/', createStagedUploadRouter({ prisma, storage, exportStorage, repository, userRepository }));

  // === Assistant chat runtime ===
  const assistantRepo = new AssistantRepository(prisma);
  const assistantRunner = new AssistantRunner(assistantRepo, providerRepository, toolDeps);
  const multiAgentOrchestrator = new MultiAgentOrchestrator(assistantRepo, assistantRunner);
  assistantRunner.setMultiAgentToolProvider(multiAgentOrchestrator);
  const assistantTurnHub = new AssistantTurnHub();

  batchWatcher.setCompletionHandler(async ({ userId, conversationId, resumeMessage }) => {
    // If a turn is currently running in this conversation, wait for it to finish
    // before launching the auto-resume turn so we don't drop the completion event.
    if (assistantTurnHub.isActive(conversationId)) {
      await assistantTurnHub.waitForIdle(conversationId);
    }
    const conversation = await assistantRepo.getConversation(userId, conversationId);
    if (!conversation) return;
    try {
      assistantTurnHub.start({
        userId,
        conversationId,
        kind: 'message',
        execute: async (emit, signal) => {
          try {
            const result = await assistantRunner.sendUserMessage({
              userId,
              conversationId,
              content: resumeMessage,
              onStatusEvent: emit,
              abortSignal: signal,
            });
            liveEvents.publishChange(userId, {
              resource: 'assistant',
              action: 'updated',
              id: conversationId,
              conversationId,
            });
            if (result.kind === 'final') return { type: 'result', kind: 'final', message: result.finalMessage, statusEvents: [] };
            if (result.kind === 'stopped') return { type: 'result', kind: 'stopped', message: result.stoppedMessage, statusEvents: [] };
            if (result.kind === 'awaiting_confirmation') return { type: 'result', kind: 'awaiting_confirmation', message: result.assistantMessage, confirmation: result.confirmation, statusEvents: [] };
            if (result.kind === 'awaiting_input') return { type: 'result', kind: 'awaiting_input', message: result.assistantMessage, toolCallId: result.toolCallId, questions: result.questions, statusEvents: [] };
            return { type: 'result', kind: 'error', error: result.error, message: result.partialMessage ?? null, statusEvents: [] };
          } catch (e: any) {
            console.error('[BatchCompletionWatcher] Auto-resume turn failed', e);
            return { type: 'error', error: e?.message || 'Failed to resume conversation after batch completion' };
          }
        },
      });
      liveEvents.publishChange(userId, {
        resource: 'assistant',
        action: 'updated',
        id: conversationId,
        conversationId,
      });
    } catch (e) {
      if (!(e instanceof TurnAlreadyRunningError)) {
        console.error('[BatchCompletionWatcher] Failed to start auto-resume turn', e);
      }
    }
  });
  void batchWatcher.reconcilePendingBatches().catch((err) => {
    console.error('[BatchCompletionWatcher] Startup reconciliation failed:', err);
  });

  app.route('/', createAssistantRouter(assistantRepo, assistantRunner, providerRepository, multiAgentOrchestrator, assistantTurnHub, prisma, liveEvents));

  // Shared legacy path (can be refactored eventually)
  app.get('/api/data', authMiddleware, async (c) => {
    try {
      const user = c.get('user') as JwtPayload;
      const data = await repository.getUserData(user.userId);
      return c.json(data);
    } catch (e) {
      console.error('[GET /api/data]', e);
      return c.json({ error: 'Failed to read data' }, 500);
    }
  });

  // === Server setup ===
  if (process.env.NODE_ENV !== 'production') {
    // Dev: Hono is the primary server, Vite is mounted as middleware
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });

    const honoListener = getRequestListener(app.fetch);

    const server = http.createServer((req, res) => {
      const url = req.url || '';
      if (url.startsWith('/api/') || url === '/dav' || url.startsWith('/dav/') || url === '/tv' || url.startsWith('/tv/') || url.startsWith('/tv?') || url.startsWith('/mcp') || url.startsWith('/authorize') || url.startsWith('/register') || url.startsWith('/token') || url.startsWith('/.well-known/') || url.startsWith('/healthz') || url.startsWith('/readyz') || url.startsWith('/api/assistant')) {
        honoListener(req, res);
      } else {
        vite.middlewares(req, res);
      }
    });

    // Increase the max body size to handle large image uploads (default is ~1MB)
    server.maxRequestsPerSocket = 0;
    (server as any).timeout = 120000; // 2 minute timeout for uploads
    projectLiveHub.attach(server);
    liveEvents.attach(server);

    server.listen(port, '0.0.0.0', () => {
      console.log(`Server running on http://localhost:${port}`);
      startQueueRecovery();
      void dlnaService.start();
    });
  } else {
    // Production: Hono serves everything
    const distPath = path.join(process.cwd(), 'dist');

    // Service worker must not be HTTP-cached so updates roll out immediately
    app.get('/sw.js', async (c) => {
      const swPath = path.join(distPath, 'sw.js');
      const body = fs.readFileSync(swPath);
      return new Response(body, {
        headers: {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Service-Worker-Allowed': '/',
        },
      });
    });

    const serveIndexHtml = () => {
      const html = fs.readFileSync(path.join(distPath, 'index.html'), 'utf-8');
      return new Response(html, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Pragma': 'no-cache',
          'Expires': '0',
        },
      });
    };

    // Serve static assets with correct MIME types
    const staticAssetMiddleware = serveStatic({ root: './dist' });
    app.use('*', async (c, next) => {
      const reqPath = c.req.path;
      if (reqPath === '/' || reqPath === '/index.html') {
        return serveIndexHtml();
      }
      const res = await staticAssetMiddleware(c, next);
      const response = res ?? c.res;
      if (reqPath.startsWith('/assets/') && response && response.status === 200) {
        response.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
      }
      return res;
    });

    // SPA fallback: return index.html for navigation routes, 404 for missing static files
    app.get('*', async (c) => {
      const reqPath = c.req.path;
      const lastSegment = reqPath.slice(reqPath.lastIndexOf('/') + 1);
      if (reqPath.startsWith('/assets/') || lastSegment.includes('.')) {
        return c.text('Not found', 404, {
          'Cache-Control': 'no-store',
        });
      }
      return serveIndexHtml();
    });

    const server = serve({ fetch: app.fetch, port }, () => {
      console.log(`Server running on http://localhost:${port}`);
      startQueueRecovery();
      void dlnaService.start();
    });
    projectLiveHub.attach(server as http.Server);
    liveEvents.attach(server as http.Server);
  }
}

startServer();
