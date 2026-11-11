-- CreateTable
CREATE TABLE "PurchaseLedgerEntry" (
    "id" TEXT NOT NULL,
    "entryDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "vendorId" TEXT NOT NULL,
    "vendorName" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "entryType" "LedgerEntryType" NOT NULL,
    "debit" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "credit" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "purchaseId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PurchaseLedgerEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseLedgerEntry_purchaseId_key" ON "PurchaseLedgerEntry"("purchaseId");

-- CreateIndex
CREATE INDEX "PurchaseLedgerEntry_vendorId_idx" ON "PurchaseLedgerEntry"("vendorId");

-- CreateIndex
CREATE INDEX "PurchaseLedgerEntry_entryDate_idx" ON "PurchaseLedgerEntry"("entryDate");

-- CreateIndex
CREATE INDEX "PurchaseLedgerEntry_purchaseId_idx" ON "PurchaseLedgerEntry"("purchaseId");

-- AddForeignKey
ALTER TABLE "PurchaseLedgerEntry" ADD CONSTRAINT "PurchaseLedgerEntry_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id") ON DELETE SET NULL ON UPDATE CASCADE;
