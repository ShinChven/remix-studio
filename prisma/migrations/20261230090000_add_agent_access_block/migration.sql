-- AlterTable
ALTER TABLE "Campaign" ADD COLUMN     "agentBlocked" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Library" ADD COLUMN     "agentBlocked" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Project" ADD COLUMN     "albumAgentBlocked" BOOLEAN NOT NULL DEFAULT false;
