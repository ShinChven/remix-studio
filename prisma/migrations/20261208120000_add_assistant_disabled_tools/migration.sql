-- AlterTable
ALTER TABLE "AssistantSetting" ADD COLUMN     "disabledTools" TEXT[] DEFAULT ARRAY[]::TEXT[];
