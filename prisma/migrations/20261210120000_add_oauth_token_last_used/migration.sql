-- AlterTable
ALTER TABLE "OAuthAccessToken" ADD COLUMN IF NOT EXISTS "lastUsedAt" TIMESTAMP(3);
