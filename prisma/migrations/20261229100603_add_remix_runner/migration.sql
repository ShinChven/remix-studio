-- AlterTable
ALTER TABLE "AlbumItem" ADD COLUMN     "runner" JSONB;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "runnerWaitMinutes" INTEGER NOT NULL DEFAULT 120;

-- CreateTable
CREATE TABLE "Runner" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "pauseReason" TEXT,
    "disabled" BOOLEAN NOT NULL DEFAULT false,
    "failedJobIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "lastError" TEXT,
    "installationId" TEXT,
    "version" TEXT,
    "updateNeeded" BOOLEAN NOT NULL DEFAULT false,
    "hardware" JSONB,
    "models" JSONB NOT NULL DEFAULT '[]',
    "modelKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "slots" INTEGER NOT NULL DEFAULT 1,
    "sessionId" TEXT,
    "lastSeenAt" TIMESTAMP(3),
    "idleSince" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Runner_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RunnerTask" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "modelKey" TEXT NOT NULL,
    "modelName" TEXT NOT NULL,
    "request" JSONB NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'queued',
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "triedRunnerIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "runnerId" TEXT,
    "runnerName" TEXT,
    "claimedAt" TIMESTAMP(3),
    "leaseExpiresAt" TIMESTAMP(3),
    "noRunnerSince" TIMESTAMP(3),
    "progress" JSONB,
    "outputKey" TEXT,
    "outputMimeType" TEXT,
    "result" JSONB,
    "savedAt" TIMESTAMP(3),
    "error" TEXT,
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RunnerTask_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RunnerTaskLog" (
    "taskId" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "seq" INTEGER NOT NULL,
    "level" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "time" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RunnerTaskLog_pkey" PRIMARY KEY ("taskId","attempt","seq")
);

-- CreateTable
CREATE TABLE "MediaFingerprint" (
    "key" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "etag" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "mimeType" TEXT NOT NULL,
    "durationSeconds" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MediaFingerprint_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX "Runner_clientId_key" ON "Runner"("clientId");

-- CreateIndex
CREATE UNIQUE INDEX "Runner_sessionId_key" ON "Runner"("sessionId");

-- CreateIndex
CREATE INDEX "Runner_userId_idx" ON "Runner"("userId");

-- CreateIndex
CREATE INDEX "Runner_providerId_idx" ON "Runner"("providerId");

-- CreateIndex
CREATE INDEX "RunnerTask_userId_state_modelKey_createdAt_idx" ON "RunnerTask"("userId", "state", "modelKey", "createdAt");

-- CreateIndex
CREATE INDEX "RunnerTask_state_leaseExpiresAt_idx" ON "RunnerTask"("state", "leaseExpiresAt");

-- CreateIndex
CREATE INDEX "RunnerTask_jobId_idx" ON "RunnerTask"("jobId");

-- CreateIndex
CREATE INDEX "RunnerTask_runnerId_state_idx" ON "RunnerTask"("runnerId", "state");

-- CreateIndex
CREATE INDEX "RunnerTask_providerId_idx" ON "RunnerTask"("providerId");

-- CreateIndex
CREATE INDEX "RunnerTask_finishedAt_idx" ON "RunnerTask"("finishedAt");

-- CreateIndex
CREATE INDEX "RunnerTaskLog_time_idx" ON "RunnerTaskLog"("time");

-- CreateIndex
CREATE INDEX "MediaFingerprint_userId_idx" ON "MediaFingerprint"("userId");

-- CreateIndex
CREATE INDEX "MediaFingerprint_createdAt_idx" ON "MediaFingerprint"("createdAt");

-- AddForeignKey
ALTER TABLE "Runner" ADD CONSTRAINT "Runner_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Runner" ADD CONSTRAINT "Runner_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "Provider"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Runner" ADD CONSTRAINT "Runner_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "OAuthClient"("clientId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RunnerTask" ADD CONSTRAINT "RunnerTask_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RunnerTask" ADD CONSTRAINT "RunnerTask_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "Job"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RunnerTask" ADD CONSTRAINT "RunnerTask_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "Provider"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RunnerTask" ADD CONSTRAINT "RunnerTask_runnerId_fkey" FOREIGN KEY ("runnerId") REFERENCES "Runner"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RunnerTaskLog" ADD CONSTRAINT "RunnerTaskLog_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "RunnerTask"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MediaFingerprint" ADD CONSTRAINT "MediaFingerprint_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
