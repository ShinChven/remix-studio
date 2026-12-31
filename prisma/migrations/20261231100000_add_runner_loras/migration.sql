-- AlterTable
ALTER TABLE "Job" ADD COLUMN "loras" JSONB;

-- AlterTable
ALTER TABLE "WorkflowItem" ADD COLUMN "runnerLora" JSONB;

-- AlterTable
ALTER TABLE "Runner" ADD COLUMN "loraKeys" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "RunnerTask" ADD COLUMN "loraKeys" TEXT[] DEFAULT ARRAY[]::TEXT[];
