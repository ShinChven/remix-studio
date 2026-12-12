-- AlterTable
ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "attachToExisting" BOOLEAN NOT NULL DEFAULT false;
