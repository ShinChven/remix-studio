-- AlterTable
ALTER TABLE "AssistantSetting" ADD COLUMN     "autoModeEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "webSearchEnabled" BOOLEAN NOT NULL DEFAULT false;
