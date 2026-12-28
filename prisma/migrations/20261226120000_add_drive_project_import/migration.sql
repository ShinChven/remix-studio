-- AlterTable
ALTER TABLE "ProjectImportTask" ADD COLUMN "driveConnectionId" TEXT,
ADD COLUMN "driveFileId" TEXT,
ADD COLUMN "bytesDownloaded" BIGINT;

-- CreateIndex
CREATE INDEX "ProjectImportTask_driveConnectionId_idx" ON "ProjectImportTask"("driveConnectionId");

-- AddForeignKey
ALTER TABLE "ProjectImportTask" ADD CONSTRAINT "ProjectImportTask_driveConnectionId_fkey" FOREIGN KEY ("driveConnectionId") REFERENCES "DriveConnection"("id") ON DELETE SET NULL ON UPDATE CASCADE;
