-- Add customer form-support fields
ALTER TABLE "Customer"
ADD COLUMN "entryDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN "remarks" TEXT;

-- Backfill entryDate from existing createdAt for consistency
UPDATE "Customer"
SET "entryDate" = "createdAt"
WHERE "entryDate" IS NULL;
