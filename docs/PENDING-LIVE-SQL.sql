-- =====================================================================
-- PENDING LIVE SQL — run this ONE file once in the Supabase SQL Editor.
-- It contains everything the live database is currently missing:
--   Section 1: Phase 27 student family-detail columns (pending since
--              26 Oct 2026 — several list endpoints need these).
--   Section 2: Phase 29 WS8 platform billing tables (PlatformPlan +
--              SchoolSubscription) for the owner billing console.
-- Safe to re-run: every statement is idempotent (IF NOT EXISTS /
-- duplicate-object guards), so running it twice changes nothing.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Section 1 — Phase 27: Student family details (father / mother / address)
-- ---------------------------------------------------------------------
ALTER TABLE "Student" ADD COLUMN IF NOT EXISTS "fatherName" TEXT;
ALTER TABLE "Student" ADD COLUMN IF NOT EXISTS "motherName" TEXT;
ALTER TABLE "Student" ADD COLUMN IF NOT EXISTS "address" TEXT;

-- ---------------------------------------------------------------------
-- Section 2 — Phase 29 WS8: platform billing (plans + school subscriptions)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "PlatformPlan" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "pricePaise" INTEGER NOT NULL,
    "periodMonths" INTEGER NOT NULL,
    "features" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlatformPlan_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "SchoolSubscription" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "amountPaise" INTEGER NOT NULL,
    "paymentNote" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SchoolSubscription_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "PlatformPlan_isActive_idx" ON "PlatformPlan"("isActive");

CREATE INDEX IF NOT EXISTS "SchoolSubscription_schoolId_status_idx" ON "SchoolSubscription"("schoolId", "status");

CREATE INDEX IF NOT EXISTS "SchoolSubscription_planId_idx" ON "SchoolSubscription"("planId");

CREATE INDEX IF NOT EXISTS "SchoolSubscription_endsAt_idx" ON "SchoolSubscription"("endsAt");

-- Foreign keys have no IF NOT EXISTS form in Postgres — guard each
-- one so a re-run of this file does not error.
DO $$
BEGIN
    ALTER TABLE "SchoolSubscription" ADD CONSTRAINT "SchoolSubscription_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
    ALTER TABLE "SchoolSubscription" ADD CONSTRAINT "SchoolSubscription_planId_fkey" FOREIGN KEY ("planId") REFERENCES "PlatformPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

-- ---------------------------------------------------------------------
-- Section 3 — Phase 32: owner hisab (per-student rate + payments).
-- NOTE (2 Nov 2026): ye updates ab app ke andar se bhi chal sakti
-- hain — Owner Console ka "Database Update" card POST
-- /platform/apply-db-updates chalata hai (wahi statements). Ye file
-- sirf record ke liye hai.
-- ---------------------------------------------------------------------
ALTER TABLE "School" ADD COLUMN IF NOT EXISTS "perStudentRatePaise" INTEGER NOT NULL DEFAULT 50000;

CREATE TABLE IF NOT EXISTS "OwnerPayment" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "amountPaise" INTEGER NOT NULL,
    "note" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OwnerPayment_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "OwnerPayment_schoolId_idx" ON "OwnerPayment"("schoolId");

DO $$
BEGIN
    ALTER TABLE "OwnerPayment" ADD CONSTRAINT "OwnerPayment_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

-- Phase 48: Student blood group (parent khud bharta hai)
ALTER TABLE "Student" ADD COLUMN IF NOT EXISTS "bloodGroup" TEXT;

-- Phase 48d: AuthSession rotation grace
ALTER TABLE "AuthSession" ADD COLUMN IF NOT EXISTS "rotatedAt" TIMESTAMP(3);

-- Phase 52: SupportTicket audience routing
ALTER TABLE "SupportTicket" ADD COLUMN IF NOT EXISTS "audience" TEXT NOT NULL DEFAULT 'OFFICE';

-- Phase 53: HomeworkTarget (specific students)
CREATE TABLE IF NOT EXISTS "HomeworkTarget" ("id" TEXT NOT NULL, "schoolId" TEXT NOT NULL, "homeworkId" TEXT NOT NULL, "studentId" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "HomeworkTarget_pkey" PRIMARY KEY ("id"), CONSTRAINT "HomeworkTarget_homeworkId_fkey" FOREIGN KEY ("homeworkId") REFERENCES "Homework"("id") ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT "HomeworkTarget_schoolId_studentId_fkey" FOREIGN KEY ("schoolId", "studentId") REFERENCES "Student"("schoolId", "id") ON DELETE CASCADE ON UPDATE CASCADE);
CREATE UNIQUE INDEX IF NOT EXISTS "HomeworkTarget_homeworkId_studentId_key" ON "HomeworkTarget"("homeworkId", "studentId");
CREATE INDEX IF NOT EXISTS "HomeworkTarget_schoolId_homeworkId_idx" ON "HomeworkTarget"("schoolId", "homeworkId");
CREATE INDEX IF NOT EXISTS "HomeworkTarget_schoolId_studentId_idx" ON "HomeworkTarget"("schoolId", "studentId");

-- Phase 58: PTM double-booking guard (partial unique index)
CREATE UNIQUE INDEX IF NOT EXISTS "PtmBooking_slot_time_booked_key" ON "PtmBooking" ("slotId", "startTime") WHERE "status" = 'BOOKED';

-- Phase 74: NFC cards — CardCredential kind + uidLast4
DO $$ BEGIN CREATE TYPE "CardKind" AS ENUM ('QR', 'NFC'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE "CardCredential" ADD COLUMN IF NOT EXISTS "kind" "CardKind" NOT NULL DEFAULT 'QR';
ALTER TABLE "CardCredential" ADD COLUMN IF NOT EXISTS "uidLast4" TEXT;

-- Phase 77: school kit — Books + Dress (Uniform) columns
ALTER TABLE "Student" ADD COLUMN IF NOT EXISTS "booksIssued" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Student" ADD COLUMN IF NOT EXISTS "dressIssued" BOOLEAN NOT NULL DEFAULT false;

-- Phase 78c: numeric command ids for ADMS getrequest (ZKTeco parses C:{id} as integer; cuid ids are ignored)
ALTER TABLE "DeviceCommand" ADD COLUMN IF NOT EXISTS "cmdNo" SERIAL;
CREATE UNIQUE INDEX IF NOT EXISTS "DeviceCommand_cmdNo_key" ON "DeviceCommand"("cmdNo");
