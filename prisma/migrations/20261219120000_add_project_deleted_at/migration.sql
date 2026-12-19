-- AlterTable
ALTER TABLE "Project" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Project_userId_deletedAt_idx" ON "Project"("userId", "deletedAt");
