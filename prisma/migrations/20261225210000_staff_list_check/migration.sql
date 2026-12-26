-- CreateEnum
CREATE TYPE "StaffFinding" AS ENUM ('HERE', 'LEFT', 'MISSING', 'UNCLEAR');

-- CreateEnum
CREATE TYPE "StaffDecision" AS ENUM ('HERE', 'LEFT', 'CONTRACTOR', 'PARTNER', 'SERVICE_ACCOUNT');

-- AlterEnum
ALTER TYPE "ChangeSource" ADD VALUE 'STAFF_LIST';

-- AlterTable
ALTER TABLE "Person" ADD COLUMN     "lastSeenOnStaffList" DATE,
ADD COLUMN     "missingFromStaffListSince" DATE;

-- CreateTable
CREATE TABLE "StaffListCheck" (
    "id" TEXT NOT NULL,
    "listDate" DATE NOT NULL,
    "sourceFilename" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "rowCount" INTEGER NOT NULL,
    "summary" JSONB NOT NULL,
    "loadedById" TEXT NOT NULL,
    "loadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "appliedById" TEXT,
    "appliedAt" TIMESTAMP(3),

    CONSTRAINT "StaffListCheck_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StaffListPerson" (
    "id" TEXT NOT NULL,
    "checkId" TEXT NOT NULL,
    "personId" TEXT NOT NULL,
    "finding" "StaffFinding" NOT NULL,
    "leaveDate" DATE,
    "number" TEXT NOT NULL DEFAULT '',
    "emails" TEXT[],
    "why" TEXT NOT NULL DEFAULT '',
    "relatedIds" TEXT[],
    "candidate" JSONB,
    "samePerson" BOOLEAN,
    "decision" "StaffDecision",
    "note" TEXT NOT NULL DEFAULT '',
    "employment" TEXT NOT NULL DEFAULT '',
    "identity" TEXT NOT NULL,
    "outcome" TEXT,

    CONSTRAINT "StaffListPerson_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "StaffListCheck_appliedAt_idx" ON "StaffListCheck"("appliedAt");

-- CreateIndex
CREATE INDEX "StaffListPerson_personId_idx" ON "StaffListPerson"("personId");

-- CreateIndex
CREATE UNIQUE INDEX "StaffListPerson_checkId_personId_key" ON "StaffListPerson"("checkId", "personId");

-- AddForeignKey
ALTER TABLE "StaffListCheck" ADD CONSTRAINT "StaffListCheck_loadedById_fkey" FOREIGN KEY ("loadedById") REFERENCES "AppUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StaffListCheck" ADD CONSTRAINT "StaffListCheck_appliedById_fkey" FOREIGN KEY ("appliedById") REFERENCES "AppUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StaffListPerson" ADD CONSTRAINT "StaffListPerson_checkId_fkey" FOREIGN KEY ("checkId") REFERENCES "StaffListCheck"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StaffListPerson" ADD CONSTRAINT "StaffListPerson_personId_fkey" FOREIGN KEY ("personId") REFERENCES "Person"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

