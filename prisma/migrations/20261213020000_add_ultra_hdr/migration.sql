-- AlterTable
ALTER TABLE "Project" ADD COLUMN IF NOT EXISTS "hdrEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN IF NOT EXISTS "hdrDefaultParams" JSONB;

-- CreateTable
CREATE TABLE IF NOT EXISTS "AlbumItemHdr" (
    "id" TEXT NOT NULL,
    "albumItemId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "preset" TEXT,
    "stops" DOUBLE PRECISION NOT NULL DEFAULT 2.5,
    "knee" DOUBLE PRECISION NOT NULL DEFAULT 0.55,
    "curve" DOUBLE PRECISION NOT NULL DEFAULT 1.2,
    "sat" DOUBLE PRECISION NOT NULL DEFAULT 0.25,
    "paramsHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "gainMapKey" TEXT,
    "gainMapSize" BIGINT,
    "optGainMapKey" TEXT,
    "optGainMapSize" BIGINT,
    "gainMapMetadata" JSONB,
    "generatedHash" TEXT,
    "error" TEXT,
    "generatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AlbumItemHdr_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "AlbumItemHdr_albumItemId_key" ON "AlbumItemHdr"("albumItemId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AlbumItemHdr_projectId_status_idx" ON "AlbumItemHdr"("projectId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AlbumItemHdr_userId_status_idx" ON "AlbumItemHdr"("userId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AlbumItemHdr_status_updatedAt_idx" ON "AlbumItemHdr"("status", "updatedAt");

-- AddForeignKey
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'AlbumItemHdr_albumItemId_fkey'
    ) THEN
        ALTER TABLE "AlbumItemHdr" ADD CONSTRAINT "AlbumItemHdr_albumItemId_fkey"
            FOREIGN KEY ("albumItemId") REFERENCES "AlbumItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- AddForeignKey
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'AlbumItemHdr_projectId_fkey'
    ) THEN
        ALTER TABLE "AlbumItemHdr" ADD CONSTRAINT "AlbumItemHdr_projectId_fkey"
            FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
