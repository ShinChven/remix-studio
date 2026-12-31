import { Hono } from 'hono';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import fs from 'fs';
import path from 'path';
import http from 'http';
import crypto from 'crypto';
import { PrismaRepository } from './db/prisma-repository';
import { S3Storage } from './storage/s3-storage';
import { UserRepository } from './auth/user-repository';
import { hashPassword, JwtPayload, authMiddleware, configureAuth } from './auth/auth';
import { createAuthRouter } from './routes/auth';
import { createLibraryRouter } from './routes/libraries';
import { createProjectRouter } from './routes/projects';
import { createProjectGroupsRouter } from './routes/project-groups';
import { createProjectNotesRouter } from './routes/project-notes';
import { createImageRouter } from './routes/images';
import { createAlbumUploadRouter } from './routes/album-uploads';
import { createVideoRouter } from './routes/videos';
import { createAudioRouter } from './routes/audios';
import { createProviderRouter } from './routes/providers';
import { createComfyUIRouter } from './routes/comfyui';
import { createCivitaiRouter } from './routes/civitai';
import { createGenerateRouter } from './routes/generate';
import { createTrashRouter } from './routes/trash';
import { createCampaignsRouter } from './routes/campaigns';
import { createPostsRouter } from './routes/posts';
import { createCampaignMediaService } from './services/campaign-media';
import { CampaignPostBatchQueue } from './services/campaign-post-batch';
import { ProviderRepository } from './db/provider-repository';
import { ProjectRepository } from './db/project-repository';
import { createStorageRouter } from './routes/storage-router';
import { createOAuthRouter } from './routes/oauth';
import { createSocialRouter } from './routes/social';
import { createReleaseRouter } from './routes/releases';
import { createProductsRouter } from './routes/products';
import { createMcpRouter } from './mcp/mcp-server';
import { createStagedUploadRouter } from './routes/staged-uploads';
import { createWatermarkDownloadRouter } from './routes/watermark-downloads';
import { createOpenApiRouter } from './open-api/router';
import { cleanupExpiredStagedUploads } from './services/staged-uploads';
import { cleanupExpiredProviderUploads } from './services/provider-upload-cache';
import { createAssistantRouter } from './routes/assistant';
import { AssistantRepository } from './db/assistant-repository';
import { AssistantRunner } from './assistant/assistant-runner';
import { MultiAgentOrchestrator } from './assistant/multi-agent-orchestrator';
import { QueueManager } from './queue/queue-manager';
import { ExportManager } from './queue/export-manager';
import { DeliveryManager } from './queue/delivery-manager';
import { ProjectImportManager } from './queue/project-import-manager';
import { PostManager } from './queue/post-manager';
import { MediaProcessingPoller } from './queue/media-processing-poller';
import { ImageProcessor } from './queue/image-processor';
import { TextProcessor } from './queue/text-processor';
import { VideoProcessor } from './queue/video-processor';
import { AudioProcessor } from './queue/audio-processor';
import { DetachedPoller } from './queue/detached-poller';
import { ComfyUIRunner } from './queue/comfyui-runner';
import { RunnerAuthorizations } from './runners/authorizations';
import { RunnerJobs } from './runners/runner-jobs';
import { RunnerService } from './runners/runner-service';
import { RunnerSettingsStore } from './runners/settings';
import { RunnerTaskFiles } from './runners/task-files';
import { RunnerTaskQueue } from './runners/task-queue';
import { createRunnerApiRouter } from './routes/runner-api';
import { createRunnersRouter } from './routes/runners';
import { ProjectLiveHub } from './live/project-live-hub';
import { ProjectCompletionNotifier } from './live/project-completion-notifier';
import { BatchCompletionWatcher } from './live/batch-completion-watcher';
import { AssistantTurnHub, TurnAlreadyRunningError } from './assistant/assistant-turn-hub';
import { UserLiveHub } from './live/user-live-hub';
import { liveOriginMiddleware } from './live/live-origin';
import { PushService } from './services/push/push-service';
import { createPushRouter } from './routes/push';
import { createAutoTagRouter } from './routes/auto-tag';
import { AutoTagQueue } from './services/auto-tag/queue';
import { UltraHdrQueue } from './queue/ultra-hdr-queue';
import { checkStorageLimit } from './utils/storage-check';
import { AccountStorageOwnership } from './utils/storage-ownership';
import { createUltraHdrRouter } from './routes/ultra-hdr';
import { UltraHdrPresetService } from './services/ultra-hdr/presets';
import { MediaCatalog } from './media-share/catalog';
import { MediaDeviceAuth } from './media-share/device-auth';
import { createMediaRouter } from './media-share/media-router';
import { createWebDavRouter } from './media-share/webdav-router';
import { createTvAppRouter } from './media-share/tv-app';
import { guardTrashedProjects } from './routes/trashed-project-guard';
import { createProjectDeletion } from './services/project-deletion';
import { DlnaService, dlnaOptionsFromEnv } from './media-share/dlna/dlna-service';

export type AppVariables = { user: JwtPayload };

export interface StorageConfig {
  endpoint?: string;
  region: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  bucket: string;
  publicEndpoint?: string;
  publicCustomDomain: boolean;
}

export interface AppConfig {
  databaseUrl: string;
  storage: StorageConfig;
  exportStorage: StorageConfig;
  autoCreateBuckets: boolean;
  /** Folder whose `db.json` is imported into an empty database; null skips the import. */
  importDataDir: string | null;
  defaultAdmin?: { email: string; password?: string };
  appVersion: string;
  env: NodeJS.ProcessEnv;
}

function parseBooleanEnv(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

/** Reads the app's configuration from environment variables, as the server does at startup. */
export function appConfigFromEnv(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): AppConfig {
  const bucket = env.S3_BUCKET || 'remix-studio';
  const publicCustomDomain = parseBooleanEnv(env.S3_PUBLIC_CUSTOM_DOMAIN, false);
  return {
    databaseUrl: env.DATABASE_URL!,
    storage: {
      endpoint: env.S3_ENDPOINT,
      region: env.AWS_REGION || 'us-east-1',
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      bucket,
      publicEndpoint: env.S3_PUBLIC_ENDPOINT,
      publicCustomDomain,
    },
    exportStorage: {
      endpoint: env.S3_ENDPOINT,
      region: env.AWS_REGION || 'us-east-1',
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      bucket: env.S3_EXPORT_BUCKET || `${bucket}-exports`,
      publicEndpoint: env.S3_EXPORT_PUBLIC_ENDPOINT || env.S3_PUBLIC_ENDPOINT,
      publicCustomDomain: env.S3_EXPORT_PUBLIC_CUSTOM_DOMAIN !== undefined
        ? parseBooleanEnv(env.S3_EXPORT_PUBLIC_CUSTOM_DOMAIN, false)
        : publicCustomDomain,
    },
    autoCreateBuckets: parseBooleanEnv(env.S3_AUTO_CREATE_BUCKET, true),
    importDataDir: parseBooleanEnv(env.SKIP_DATA_IMPORT, false) ? null : path.join(cwd, 'data'),
    defaultAdmin: env.DEFAULT_ADMIN_EMAIL
      ? { email: env.DEFAULT_ADMIN_EMAIL, password: env.DEFAULT_ADMIN_PASSWORD }
      : undefined,
    appVersion: JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf-8')).version as string,
    env,
  };
}

const memMb = (b: number) => +(b / 1024 / 1024).toFixed(1);

/**
 * Builds the Hono app and every service behind it. Nothing runs in the
 * background until `startBackgroundWork()` is called, apart from the job
 * poller the QueueManager starts itself.
 */
export async function createApp(config: AppConfig) {
  const pool = new Pool({ connectionString: config.databaseUrl });
  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter });
  await prisma.$connect();

  const storageOwnership = new AccountStorageOwnership(prisma, config.storage.bucket);
  const repository = new PrismaRepository(prisma, storageOwnership);
  if (config.importDataDir) await repository.autoImportJson(config.importDataDir);

  const userRepository = new UserRepository(prisma);
  configureAuth(userRepository);
  const providerRepository = new ProviderRepository(prisma);
  const projectRepository = new ProjectRepository(prisma, storageOwnership);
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

  const storage = new S3Storage(config.storage);
  await storage.ensureBucket(config.autoCreateBuckets);
  const exportStorage = new S3Storage(config.exportStorage);
  await exportStorage.ensureBucket(config.autoCreateBuckets);

  const ultraHdrQueue = new UltraHdrQueue(prisma, storage, projectEvents, config.env, (userId, incomingBytes) =>
    checkStorageLimit(userId, incomingBytes, userRepository, storage, exportStorage, repository));
  const imageProcessor = new ImageProcessor(projectRepository, storage, userRepository, exportStorage, projectEvents, ultraHdrQueue);
  const textProcessor = new TextProcessor(projectRepository, projectEvents);
  const videoProcessor = new VideoProcessor(projectRepository, storage, userRepository, exportStorage, projectEvents);
  const audioProcessor = new AudioProcessor(projectRepository, storage, userRepository, exportStorage, projectEvents);
  const detachedPoller = new DetachedPoller(prisma, providerRepository, projectRepository, imageProcessor, videoProcessor, projectEvents, audioProcessor);
  const queueManager = new QueueManager(prisma, providerRepository, projectRepository, storage, imageProcessor, textProcessor, videoProcessor, audioProcessor, detachedPoller, projectEvents);
  const comfyUIRunner = new ComfyUIRunner(projectRepository, storage, imageProcessor, videoProcessor, projectEvents);
  queueManager.setComfyRunner(comfyUIRunner);

  // === Remix Runner: the user's own machines ===
  const runnerSettings = new RunnerSettingsStore(prisma);
  const runnerFiles = new RunnerTaskFiles(prisma, storage);
  const runnerJobs = new RunnerJobs(prisma, providerRepository, projectRepository, storage, runnerFiles, runnerSettings, imageProcessor, videoProcessor, projectEvents,
    (userId, projectId, status) => projectLiveHub.publishJobProgress(userId, projectId, status));
  const runnerQueue = new RunnerTaskQueue(prisma, runnerSettings, {
    onTaskChange: (task, change) => runnerJobs.onTaskChange(task, change),
    onRunnerChange: (userId) => liveEvents.publishChange(userId, { resource: 'runner', action: 'updated' }),
  });
  runnerJobs.setQueue(runnerQueue);
  queueManager.setRunnerJobs(runnerJobs);
  const runnerService = new RunnerService(prisma, runnerQueue, runnerJobs, runnerSettings, runnerFiles, liveEvents);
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
  const exportManager = new ExportManager(repository, storage, exportStorage, userRepository, prisma);
  const deliveryManager = new DeliveryManager(repository, exportStorage, prisma, storage);
  const projectImportManager = new ProjectImportManager(repository, storage, exportStorage, userRepository, projectEvents, prisma, ultraHdrQueue);
  const postManager = new PostManager(prisma, storage, liveEvents);
  const mediaProcessingPoller = new MediaProcessingPoller(prisma, storage, liveEvents);

  // === Auto-provision default admin ===
  if (config.defaultAdmin) {
    const { email, password } = config.defaultAdmin;
    const existing = await userRepository.findByEmail(email);
    if (!existing) {
      const passwordHash = password ? await hashPassword(password) : null;
      await userRepository.createUser({
        pk: 'USER',
        sk: crypto.randomUUID(),
        email,
        passwordHash,
        role: 'admin',
        status: 'active',
        createdAt: Date.now(),
      });
      console.log(`Auto-provisioned default admin user: ${email}${password ? '' : ' (no password, use OAuth to sign in)'}`);
    }
  }

  // === Hono app ===
  const app = new Hono<{ Variables: AppVariables }>();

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
  // A project in the recycle bin answers "not found" on every path of its own.
  guardTrashedProjects(app, prisma, [
    { prefix: '/api/projects', param: 'id', notFound: (c) => c.json({ error: 'Project not found' }, 404) },
    {
      prefix: '/api/open/albums',
      param: 'albumId',
      notFound: (c) => {
        c.header('Cache-Control', 'no-store');
        return c.json({ error: { code: 'not_found', message: 'Album not found.' } }, 404);
      },
    },
  ]);

  app.route('/', createAuthRouter(userRepository));
  app.route('/', createLibraryRouter(repository, storage, userRepository, exportStorage, exportManager, liveEvents, projectEvents));
  const projectDeletion = createProjectDeletion({ repository, storage, exportManager, queueManager, projectEvents });
  app.route('/', createProjectRouter(repository, userRepository, storage, exportStorage, queueManager, exportManager, deliveryManager, projectImportManager, prisma, providerRepository, projectDeletion, projectEvents, liveEvents));
  app.route('/', createProjectGroupsRouter(repository, storage, liveEvents, projectEvents));
  app.route('/', createProjectNotesRouter(repository, projectEvents));
  app.route('/', createImageRouter(storage, exportStorage, repository, userRepository));
  app.route('/', createVideoRouter(storage, exportStorage, repository, userRepository));
  app.route('/', createAudioRouter(storage, exportStorage, repository, userRepository));
  app.route('/', createProviderRouter(providerRepository));
  app.route('/', createRunnersRouter(runnerService));
  app.route('/', createRunnerApiRouter({ prisma, storage, service: runnerService }));
  app.route('/', createComfyUIRouter());
  app.route('/', createCivitaiRouter(providerRepository));
  app.route('/', createGenerateRouter(providerRepository));
  app.route('/', createTrashRouter(repository, storage, projectDeletion, projectEvents, liveEvents, ultraHdrQueue));
  app.route('/', createStorageRouter(repository, userRepository, storage, exportStorage));
  app.route('/', createCampaignsRouter(prisma, storage, liveEvents));
  // One queue for batch post creation, shared by the campaign pages and the MCP tools.
  const campaignPostBatches = new CampaignPostBatchQueue({
    campaignMedia: createCampaignMediaService({ prisma, storage, exportStorage, repository, userRepository }),
    onPostCreated: (userId, campaignId, postId) => liveEvents.publishChange(userId, { resource: 'post', action: 'created', id: postId, campaignId }),
  });
  app.route('/', createPostsRouter(prisma, postManager, providerRepository, storage, exportStorage, repository, userRepository, liveEvents, campaignPostBatches));
  app.route('/', createOAuthRouter(prisma, new RunnerAuthorizations(prisma, runnerService)));
  app.route('/', createSocialRouter(prisma));
  app.route('/', createReleaseRouter(prisma));
  app.route('/', createProductsRouter(prisma, deliveryManager));
  app.route('/', createPushRouter(pushService));
  const autoTagQueue = new AutoTagQueue({ prisma, repository, storage, projectEvents, liveEvents });
  app.route('/', createAutoTagRouter(prisma, repository, autoTagQueue));
  app.route('/', createAlbumUploadRouter({ prisma, storage, exportStorage, repository, userRepository, ultraHdrQueue, projectEvents }));
  app.route('/', createUltraHdrRouter(prisma, storage, ultraHdrQueue, exportManager, new UltraHdrPresetService(prisma, liveEvents), projectEvents, { repository, userRepository, exportStorage }));

  // === Media sharing: TV mode, WebDAV and DLNA ===
  const mediaCatalog = new MediaCatalog(prisma);
  const mediaDeviceAuth = new MediaDeviceAuth(prisma);
  const dlnaService = new DlnaService(prisma, mediaCatalog, mediaDeviceAuth, storage, dlnaOptionsFromEnv(config.env, config.appVersion));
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
    ultraHdrQueue,
    campaignPostBatches,
    projectEvents,
    liveEvents,
  };
  app.route('/', createMcpRouter(prisma, toolDeps));
  app.route('/', createStagedUploadRouter({ prisma, storage, exportStorage, repository, userRepository }));
  app.route('/', createWatermarkDownloadRouter({ repository, userRepository, storage }));
  app.route('/', createOpenApiRouter({ env: config.env, prisma, repository, userRepository, storage, exportStorage, projectEvents, liveEvents }));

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

  const timers: ReturnType<typeof setInterval>[] = [];
  let backgroundStarted = false;
  let queueRecoveryStarted = false;

  /** Starts the worker loops and periodic cleanups the running server needs. */
  function startBackgroundWork() {
    if (backgroundStarted) return;
    backgroundStarted = true;
    comfyUIRunner.start();
    runnerService.start();
    exportManager.startWorkerLoop();
    deliveryManager.startWorkerLoop();
    projectImportManager.startWorkerLoop();
    postManager.start();
    mediaProcessingPoller.start();

    // Purge expired refresh token sessions every hour
    const runSessionCleanup = async () => {
      try {
        const deleted = await userRepository.cleanExpiredSessions();
        if (deleted > 0) console.log(`[SessionCleanup] Removed ${deleted} expired session(s).`);
      } catch (e) {
        console.error('[SessionCleanup] Failed to clean expired sessions:', e);
      }
    };
    runSessionCleanup();
    timers.push(setInterval(runSessionCleanup, 60 * 60 * 1000));

    // Delete staged MCP uploads that expired or whose upload URL lapsed unused.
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
    timers.push(setInterval(runStagedUploadCleanup, 60 * 60 * 1000));

    // Periodic memory snapshot to distinguish heap leak vs native (Sharp/ffmpeg) growth.
    timers.push(setInterval(() => {
      const m = process.memoryUsage();
      console.log(
        `[mem] rss=${memMb(m.rss)}MB heap=${memMb(m.heapUsed)}/${memMb(m.heapTotal)}MB ext=${memMb(m.external)}MB`
      );
    }, 30 * 1000));

    void batchWatcher.reconcilePendingBatches().catch((err) => {
      console.error('[BatchCompletionWatcher] Startup reconciliation failed:', err);
    });
  }

  /** Resumes jobs that were queued or running when the server last stopped. */
  function startQueueRecovery() {
    if (queueRecoveryStarted) return;
    queueRecoveryStarted = true;
    queueManager.recoverTasks().catch((error) => {
      console.error('[QueueManager] Task recovery failed:', error);
    });
    ultraHdrQueue.recoverInterrupted().catch((error) => {
      console.error('[UltraHdrQueue] Recovery failed:', error);
    });
  }

  /** Connects the live-update WebSockets to the HTTP server. */
  function attachLive(server: http.Server) {
    projectLiveHub.attach(server);
    liveEvents.attach(server);
  }

  /** Stops background work and closes the database connection. */
  async function close() {
    for (const timer of timers) clearInterval(timer);
    detachedPoller.stop();
    comfyUIRunner.stop();
    runnerService.stop();
    exportManager.stopWorkerLoop();
    deliveryManager.stopWorkerLoop();
    projectImportManager.stopWorkerLoop();
    postManager.stop();
    mediaProcessingPoller.stop();
    ultraHdrQueue.stop();
    await dlnaService.stop().catch(() => {});
    await prisma.$disconnect();
    await pool.end().catch(() => {});
  }

  return {
    app,
    prisma,
    storage,
    exportStorage,
    repository,
    userRepository,
    providerRepository,
    projectRepository,
    assistantRepo,
    queueManager,
    runnerService,
    dlnaService,
    /** What the MCP tools and the assistant run with. */
    toolDeps,
    startBackgroundWork,
    startQueueRecovery,
    attachLive,
    close,
  };
}

export type AppContext = Awaited<ReturnType<typeof createApp>>;
