require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const fs = require('fs');
const path = require('path');
const { Decimal } = require('@prisma/client/runtime/library');
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

function serialize(value) {
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Decimal) return value.toString();
  if (Array.isArray(value)) return value.map(serialize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, innerValue]) => [key, serialize(innerValue)]));
  }
  return value;
}

async function main() {
  const snapshot = {
    exportedAt: new Date().toISOString(),
    data: {
      categories: await prisma.category.findMany({ orderBy: { createdAt: 'asc' } }),
      subCategories: await prisma.subCategory.findMany({ orderBy: { createdAt: 'asc' } }),
      products: await prisma.product.findMany({ orderBy: { createdAt: 'asc' } }),
      stockMovements: await prisma.stockMovement.findMany({ orderBy: { createdAt: 'asc' } }),
      sales: await prisma.sale.findMany({ orderBy: { createdAt: 'asc' } }),
      saleItems: await prisma.saleItem.findMany({ orderBy: { id: 'asc' } }),
      purchases: await prisma.purchase.findMany({ orderBy: { createdAt: 'asc' } }),
      purchaseItems: await prisma.purchaseItem.findMany({ orderBy: { id: 'asc' } }),
      customers: await prisma.customer.findMany({ orderBy: { createdAt: 'asc' } }),
      vendors: await prisma.vendor.findMany({ orderBy: { createdAt: 'asc' } }),
      warehouses: await prisma.warehouse.findMany({ orderBy: { createdAt: 'asc' } }),
      paymentReceipts: await prisma.paymentReceipt.findMany({ orderBy: { createdAt: 'asc' } }),
      ledgerEntries: await prisma.ledgerEntry.findMany({ orderBy: { createdAt: 'asc' } }),
      purchaseLedgerEntries: await prisma.purchaseLedgerEntry.findMany({ orderBy: { createdAt: 'asc' } }),
      saleReturns: await prisma.saleReturn.findMany({ orderBy: { createdAt: 'asc' } }),
      saleReturnItems: await prisma.saleReturnItem.findMany({ orderBy: { id: 'asc' } }),
      users: await prisma.user.findMany({ orderBy: { id: 'asc' } }),
    },
  };

  const targetPath = path.resolve(__dirname, '../prisma/postgres-export.json');
  fs.writeFileSync(targetPath, JSON.stringify(serialize(snapshot), null, 2));
  console.log(`Exported PostgreSQL snapshot to ${targetPath}`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
