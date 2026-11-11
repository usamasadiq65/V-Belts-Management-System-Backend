import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

// Self-healing database migrations on startup for existing desktop installations
async function runStartupMigrations() {
  try {
    // 1. Create MiscSale table if not exists
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "MiscSale" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "customerId" TEXT NOT NULL,
        "customerName" TEXT NOT NULL,
        "saleDate" DATETIME NOT NULL,
        "amount" DECIMAL NOT NULL,
        "remarks" TEXT,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // 2. Add miscSaleId column to LedgerEntry if it doesn't exist
    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE "LedgerEntry" ADD COLUMN "miscSaleId" TEXT
      `);
    } catch (err) {
      // Ignore if column already exists
    }

    // 3. Add serialNo column to SaleItem if it doesn't exist
    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE "SaleItem" ADD COLUMN "serialNo" INTEGER
      `);
    } catch (err) {
      // Ignore if column already exists
    }

    // Add warehouse column to SaleItem if it doesn't exist
    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE "SaleItem" ADD COLUMN "warehouse" TEXT
      `);
    } catch (err) {
      // Ignore if column already exists
    }

    // Add warehouse column to Sale if it doesn't exist
    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE "Sale" ADD COLUMN "warehouse" TEXT
      `);
    } catch (err) {
      // Ignore if column already exists
    }

    // Add modeOfSale column to Sale if it doesn't exist
    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE "Sale" ADD COLUMN "modeOfSale" TEXT
      `);
    } catch (err) {
      // Ignore if column already exists
    }

    // Add bookingNo column to Sale if it doesn't exist
    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE "Sale" ADD COLUMN "bookingNo" INTEGER
      `);
    } catch (err) {
      // Ignore if column already exists
    }

    // Add bookingCompany column to Sale if it doesn't exist
    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE "Sale" ADD COLUMN "bookingCompany" TEXT
      `);
    } catch (err) {
      // Ignore if column already exists
    }

    // 4. Add accountNo column to Bank if it doesn't exist
    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE "Bank" ADD COLUMN "accountNo" TEXT
      `);
    } catch (err) {
      // Ignore if column already exists
    }

    // Add accountName column to Bank if it doesn't exist
    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE "Bank" ADD COLUMN "accountName" TEXT
      `);
    } catch (err) {
      // Ignore if column already exists
    }

    // Add brandGroup column to SubCategory if it doesn't exist
    try {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE "SubCategory" ADD COLUMN "brandGroup" TEXT
      `);
    } catch (err) {
      // Ignore if column already exists
    }

    // 5. Create index/unique constraints
    try {
      await prisma.$executeRawUnsafe(`
        CREATE UNIQUE INDEX IF NOT EXISTS "LedgerEntry_miscSaleId_key" ON "LedgerEntry"("miscSaleId")
      `);
    } catch (err) {
      // Ignore
    }

    try {
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS "SaleItem_serialNo_idx" ON "SaleItem"("serialNo")
      `);
    } catch (err) {
      // Ignore
    }

    try {
      await prisma.$executeRawUnsafe(`
        CREATE INDEX IF NOT EXISTS "Bank_accountNo_idx" ON "Bank"("accountNo")
      `);
    } catch (err) {
      // Ignore
    }

    console.log("✅ Database startup migrations executed successfully.");
  } catch (err) {
    const errorName = err instanceof Error ? err.name : 'UnknownError';
    console.error(JSON.stringify({ event: 'startup_migration_failed', errorName }));
  }
}

// These legacy self-healing statements are SQLite-specific. Keep them limited
// to local desktop installations; production schemas are managed explicitly.
if (process.env.DATABASE_PROVIDER !== 'postgresql' && process.env.NODE_ENV !== 'production') {
  runStartupMigrations();
}

export default prisma;
