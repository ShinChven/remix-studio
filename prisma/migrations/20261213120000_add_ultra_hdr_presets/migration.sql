-- AlterTable
ALTER TABLE "AlbumItemHdr" ADD COLUMN IF NOT EXISTS "gainMapQuality" INTEGER NOT NULL DEFAULT 100,
ADD COLUMN IF NOT EXISTS "gainMapScale" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE IF NOT EXISTS "UltraHdrPreset" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "stops" DOUBLE PRECISION NOT NULL,
    "knee" DOUBLE PRECISION NOT NULL,
    "curve" DOUBLE PRECISION NOT NULL,
    "sat" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UltraHdrPreset_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "UltraHdrPreset_userId_createdAt_idx" ON "UltraHdrPreset"("userId", "createdAt");

-- AddForeignKey
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'UltraHdrPreset_userId_fkey'
    ) THEN
        ALTER TABLE "UltraHdrPreset" ADD CONSTRAINT "UltraHdrPreset_userId_fkey"
            FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
