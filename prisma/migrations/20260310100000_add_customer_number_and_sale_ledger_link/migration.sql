-- AlterTable
ALTER TABLE "Customer" ADD COLUMN "customerNumber" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "LedgerEntry" ADD COLUMN "saleId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "LedgerEntry_saleId_key" ON "LedgerEntry"("saleId");

-- CreateIndex
CREATE INDEX "LedgerEntry_saleId_idx" ON "LedgerEntry"("saleId");

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "Sale"("id") ON DELETE SET NULL ON UPDATE CASCADE;
