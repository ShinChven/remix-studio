-- AlterTable
ALTER TABLE "AlbumItem" ADD COLUMN     "height" INTEGER,
ADD COLUMN     "width" INTEGER;

-- AlterTable
ALTER TABLE "TrashItem" ADD COLUMN     "height" INTEGER,
ADD COLUMN     "runner" JSONB,
ADD COLUMN     "width" INTEGER;
