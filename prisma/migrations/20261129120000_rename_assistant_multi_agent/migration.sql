-- Rename multi-agent tables
ALTER TABLE "AssistantSwarmRun" RENAME TO "AssistantMultiAgentRun";
ALTER TABLE "AssistantSwarmAgent" RENAME TO "AssistantAgent";
ALTER TABLE "AssistantSwarmBlackboardEntry" RENAME TO "AssistantMultiAgentBlackboardEntry";

-- Rename columns
ALTER TABLE "AssistantAgent" RENAME COLUMN "swarmRunId" TO "multiAgentRunId";
ALTER TABLE "AssistantMultiAgentBlackboardEntry" RENAME COLUMN "swarmRunId" TO "multiAgentRunId";
ALTER TABLE "AssistantMessage" RENAME COLUMN "swarmAgentId" TO "agentId";
ALTER TABLE "AssistantPendingConfirmation" RENAME COLUMN "swarmAgentId" TO "agentId";
ALTER TABLE "AssistantSetting" RENAME COLUMN "swarmEnabled" TO "multiAgentEnabled";
ALTER TABLE "AssistantSetting" RENAME COLUMN "swarmWorkerProviderId" TO "multiAgentWorkerProviderId";
ALTER TABLE "AssistantSetting" RENAME COLUMN "swarmWorkerModelId" TO "multiAgentWorkerModelId";
ALTER TABLE "AssistantSetting" RENAME COLUMN "swarmPresetsJson" TO "multiAgentPresetsJson";

-- Rename primary keys
ALTER TABLE "AssistantMultiAgentRun" RENAME CONSTRAINT "AssistantSwarmRun_pkey" TO "AssistantMultiAgentRun_pkey";
ALTER TABLE "AssistantAgent" RENAME CONSTRAINT "AssistantSwarmAgent_pkey" TO "AssistantAgent_pkey";
ALTER TABLE "AssistantMultiAgentBlackboardEntry" RENAME CONSTRAINT "AssistantSwarmBlackboardEntry_pkey" TO "AssistantMultiAgentBlackboardEntry_pkey";

-- Rename indexes
ALTER INDEX "AssistantSwarmRun_conversationId_createdAt_idx" RENAME TO "AssistantMultiAgentRun_conversationId_createdAt_idx";
ALTER INDEX "AssistantSwarmAgent_swarmRunId_createdAt_idx" RENAME TO "AssistantAgent_multiAgentRunId_createdAt_idx";
ALTER INDEX "AssistantSwarmBlackboardEntry_conversationId_updatedAt_idx" RENAME TO "AssistantMultiAgentBlackboardEntry_conversationId_updatedAt_idx";
ALTER INDEX "AssistantSwarmBlackboardEntry_swarmRunId_key_key" RENAME TO "AssistantMultiAgentBlackboardEntry_multiAgentRunId_key_key";
ALTER INDEX "AssistantMessage_swarmAgentId_createdAt_idx" RENAME TO "AssistantMessage_agentId_createdAt_idx";
ALTER INDEX "AssistantPendingConfirmation_swarmAgentId_status_idx" RENAME TO "AssistantPendingConfirmation_agentId_status_idx";

-- Rename foreign keys
ALTER TABLE "AssistantMessage" RENAME CONSTRAINT "AssistantMessage_swarmAgentId_fkey" TO "AssistantMessage_agentId_fkey";
ALTER TABLE "AssistantPendingConfirmation" RENAME CONSTRAINT "AssistantPendingConfirmation_swarmAgentId_fkey" TO "AssistantPendingConfirmation_agentId_fkey";
ALTER TABLE "AssistantMultiAgentRun" RENAME CONSTRAINT "AssistantSwarmRun_conversationId_fkey" TO "AssistantMultiAgentRun_conversationId_fkey";
ALTER TABLE "AssistantAgent" RENAME CONSTRAINT "AssistantSwarmAgent_swarmRunId_fkey" TO "AssistantAgent_multiAgentRunId_fkey";
ALTER TABLE "AssistantMultiAgentBlackboardEntry" RENAME CONSTRAINT "AssistantSwarmBlackboardEntry_swarmRunId_fkey" TO "AssistantMultiAgentBlackboardEntry_multiAgentRunId_fkey";
