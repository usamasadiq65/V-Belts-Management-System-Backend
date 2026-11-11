-- Create enum for category pricing formulas
CREATE TYPE "CategoryFormula" AS ENUM ('SIZE_ONLY', 'MULTIPLIER_SIZE', 'MULTIPLIER_SIZE_MM', 'DIRECT_INPUT');

-- Add formula column with safe default
ALTER TABLE "Category"
ADD COLUMN "formula" "CategoryFormula" NOT NULL DEFAULT 'SIZE_ONLY';

-- Backfill existing categories to preserve prior hardcoded behavior
UPDATE "Category"
SET "formula" = CASE
  WHEN LOWER("name") LIKE '%timing%' THEN 'DIRECT_INPUT'::"CategoryFormula"
  WHEN LOWER("name") LIKE '%pk%' THEN 'MULTIPLIER_SIZE_MM'::"CategoryFormula"
  WHEN LOWER("name") LIKE '%cogged banded%' THEN 'MULTIPLIER_SIZE'::"CategoryFormula"
  ELSE 'SIZE_ONLY'::"CategoryFormula"
END;
