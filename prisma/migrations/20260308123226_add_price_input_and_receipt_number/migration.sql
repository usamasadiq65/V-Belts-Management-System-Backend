-- AlterTable
ALTER TABLE "PaymentReceipt" ADD COLUMN     "receiptNumber" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "SaleItem" ADD COLUMN     "priceInput" DECIMAL(10,2) NOT NULL DEFAULT 0;
