-- CreateTable
CREATE TABLE "Bank" (
    "id" TEXT NOT NULL,
    "receiverBank" TEXT NOT NULL,
    "receiverName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Bank_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Bank_receiverBank_idx" ON "Bank"("receiverBank");

-- CreateIndex
CREATE INDEX "Bank_receiverName_idx" ON "Bank"("receiverName");
