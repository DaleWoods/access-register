-- CreateEnum
CREATE TYPE "StagedStatusQuestion" AS ENUM ('STILL_LISTED', 'REMOVED_IN_FILE');

-- AlterTable
ALTER TABLE "AccessRecord" ADD COLUMN     "stillListedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "StagedRow" ADD COLUMN     "applyStatus" BOOLEAN,
ADD COLUMN     "currentPersonId" TEXT,
ADD COLUMN     "statusQuestion" "StagedStatusQuestion";

-- CreateIndex
CREATE INDEX "StagedRow_batchId_statusQuestion_idx" ON "StagedRow"("batchId", "statusQuestion");

