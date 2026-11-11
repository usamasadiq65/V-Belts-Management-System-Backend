require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const fs = require('fs');
const path = require('path');
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

const snapshotPath = process.env.IMPORT_SNAPSHOT_PATH
  ? path.resolve(process.env.IMPORT_SNAPSHOT_PATH)
  : null;

function chunk(items, size) {
  const chunks = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

async function insertMany(model, rows) {
  for (const batch of chunk(rows, 100)) {
    if (batch.length > 0) {
      await model.createMany({ data: batch });
    }
  }
}

async function main() {
  if (process.env.ALLOW_DATA_REPLACE !== 'true') {
    throw new Error('Import replaces existing application data. Set ALLOW_DATA_REPLACE=true only after making a verified backup.');
  }
  if (!snapshotPath) {
    throw new Error('Set IMPORT_SNAPSHOT_PATH to a private snapshot file outside the Git repository.');
  }
  if (!fs.existsSync(snapshotPath)) {
    throw new Error('The configured import snapshot file was not found.');
  }

  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  const data = snapshot.data;
  const requiredCollections = [
    'categories', 'subCategories', 'products', 'customers', 'vendors', 'warehouses', 'users',
    'sales', 'purchases', 'stockMovements', 'saleItems', 'purchaseItems', 'paymentReceipts',
    'ledgerEntries', 'purchaseLedgerEntries', 'saleReturns', 'saleReturnItems',
  ];
  if (!data || requiredCollections.some((collection) => !Array.isArray(data[collection]))) {
    throw new Error('The configured import snapshot has an invalid structure.');
  }

  await prisma.saleReturnItem.deleteMany();
  await prisma.saleReturn.deleteMany();
  await prisma.purchaseLedgerEntry.deleteMany();
  await prisma.ledgerEntry.deleteMany();
  await prisma.paymentReceipt.deleteMany();
  await prisma.purchaseItem.deleteMany();
  await prisma.purchase.deleteMany();
  await prisma.saleItem.deleteMany();
  await prisma.sale.deleteMany();
  await prisma.stockMovement.deleteMany();
  await prisma.product.deleteMany();
  await prisma.subCategory.deleteMany();
  await prisma.category.deleteMany();
  await prisma.warehouse.deleteMany();
  await prisma.vendor.deleteMany();
  await prisma.customer.deleteMany();
  await prisma.user.deleteMany();

  await insertMany(prisma.category, data.categories);
  await insertMany(prisma.subCategory, data.subCategories);
  await insertMany(prisma.product, data.products);
  await insertMany(prisma.customer, data.customers);
  await insertMany(prisma.vendor, data.vendors);
  await insertMany(prisma.warehouse, data.warehouses);
  await insertMany(prisma.user, data.users);
  await insertMany(prisma.sale, data.sales);
  await insertMany(prisma.purchase, data.purchases);
  await insertMany(prisma.stockMovement, data.stockMovements);
  await insertMany(prisma.saleItem, data.saleItems);
  await insertMany(prisma.purchaseItem, data.purchaseItems);
  await insertMany(prisma.paymentReceipt, data.paymentReceipts);
  await insertMany(prisma.ledgerEntry, data.ledgerEntries);
  await insertMany(prisma.purchaseLedgerEntry, data.purchaseLedgerEntries);
  await insertMany(prisma.saleReturn, data.saleReturns);
  await insertMany(prisma.saleReturnItem, data.saleReturnItems);

  console.log('Imported PostgreSQL snapshot into SQLite database.');
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
