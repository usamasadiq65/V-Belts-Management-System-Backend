-- Add fields used by the current V-Belts app without dropping or replacing data.
ALTER TABLE "Sale"
  ADD COLUMN IF NOT EXISTS "cashCustomerCity" TEXT,
  ADD COLUMN IF NOT EXISTS "cashCustomerName" TEXT,
  ADD COLUMN IF NOT EXISTS "cashCustomerPhone" TEXT;

ALTER TABLE "Bank"
  ADD COLUMN IF NOT EXISTS "ibanNo" TEXT;

ALTER TABLE "MiscSale"
  ADD COLUMN IF NOT EXISTS "miscSaleNumber" INTEGER NOT NULL DEFAULT 0;

-- Fill only the new/defaulted invoice number field for existing miscellaneous
-- sales. Stable ordering keeps this additive update repeatable and preserves rows.
WITH ranked AS (
  SELECT "id", ROW_NUMBER() OVER (ORDER BY "createdAt", "id") AS sequence_number
  FROM "MiscSale"
  WHERE "miscSaleNumber" = 0
)
UPDATE "MiscSale" AS misc
SET "miscSaleNumber" = ranked.sequence_number
FROM ranked
WHERE misc."id" = ranked."id";

CREATE INDEX IF NOT EXISTS "Sale_cashCustomerName_idx" ON "Sale"("cashCustomerName");
CREATE INDEX IF NOT EXISTS "Sale_cashCustomerPhone_idx" ON "Sale"("cashCustomerPhone");
CREATE INDEX IF NOT EXISTS "Bank_ibanNo_idx" ON "Bank"("ibanNo");
