-- AlterTable
ALTER TABLE "Provider" ADD COLUMN IF NOT EXISTS "modelSettings" JSONB;
