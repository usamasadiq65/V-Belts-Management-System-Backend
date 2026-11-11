/**
 * DIAGNOSTIC SCRIPT: Find products where warehouse stock sum > currentStock
 * (i.e., products that would show a split in the sales modal)
 *
 * Run from: d:\Amam-latest\app\backend
 * Command:  node scripts/find-split-products.js
 */

const Database = require('better-sqlite3');
const path = require('path');

const DB_PATH = path.join(__dirname, '..', 'prisma', 'amam.sqlite');
const db = new Database(DB_PATH, { readonly: true });

console.log('\n==============================================');
console.log('  WAREHOUSE SPLIT BUG DIAGNOSTIC');
console.log('==============================================\n');

// 1. Get all products with stock > 0
const products = db.prepare(`
    SELECT id, name, currentStock
    FROM Product
    WHERE currentStock > 0 AND isActive = 1
    ORDER BY name
`).all();

console.log(`Checking ${products.length} products with stock > 0...\n`);

// 2. Get the default warehouse (prefer 2ND FLOOR, else oldest)
const has2ndFloor = db.prepare(`SELECT name FROM Warehouse WHERE name = '2ND FLOOR' LIMIT 1`).get();
let defaultWarehouse;
if (has2ndFloor) {
    defaultWarehouse = '2ND FLOOR';
} else {
    const oldest = db.prepare(`SELECT name FROM Warehouse ORDER BY createdAt ASC LIMIT 1`).get();
    defaultWarehouse = oldest ? oldest.name : '2ND FLOOR';
}
console.log(`Default warehouse (fallback): ${defaultWarehouse}\n`);

// 3. Get all purchases (for purchase warehouse lookup)
const allPurchases = db.prepare(`SELECT id, warehouse FROM Purchase`).all();
const purchaseWarehouseMap = new Map();
for (const p of allPurchases) {
    purchaseWarehouseMap.set(p.id, p.warehouse);
}

// 4. For each product, compute per-warehouse stock
const buggyProducts = [];
const allProductsInfo = [];

for (const product of products) {
    const movements = db.prepare(`
        SELECT quantity, movementType, referenceType, referenceId
        FROM StockMovement
        WHERE productId = ?
    `).all(product.id);

    // Compute per-warehouse net stock
    const warehouseStock = {};
    for (const m of movements) {
        // Extract warehouse from referenceType (e.g. "supplier:HOME" -> "HOME")
        let warehouse = null;
        if (m.referenceType) {
            const colonIdx = m.referenceType.indexOf(':');
            if (colonIdx >= 0) {
                const extracted = m.referenceType.slice(colonIdx + 1).trim();
                if (extracted) warehouse = extracted;
            }
            if (!warehouse && m.referenceType === 'purchase' && m.referenceId) {
                warehouse = purchaseWarehouseMap.get(m.referenceId) || null;
            }
        }
        if (!warehouse) warehouse = defaultWarehouse;

        const change = m.movementType === 'IN' ? m.quantity : -m.quantity;
        warehouseStock[warehouse] = (warehouseStock[warehouse] || 0) + change;
    }

    // Separate positive and negative
    let negativeTotal = 0;
    const positiveWarehouses = [];
    for (const [name, stock] of Object.entries(warehouseStock)) {
        if (stock < 0) negativeTotal += Math.abs(stock);
        else if (stock > 0) positiveWarehouses.push({ name, stock });
    }

    // Sort descending by stock
    positiveWarehouses.sort((a, b) => b.stock - a.stock);

    // Deduct negatives from positives
    for (const w of positiveWarehouses) {
        if (negativeTotal <= 0) break;
        const deduction = Math.min(w.stock, negativeTotal);
        w.stock -= deduction;
        negativeTotal -= deduction;
    }

    // Apply the BUGGY cap (same as current code)
    const totalCurrentStock = product.currentStock;
    const buggyResult = positiveWarehouses
        .map(w => ({
            warehouse: w.name,
            stock: Math.max(0, Math.min(w.stock, totalCurrentStock))  // <-- BUG
        }))
        .filter(w => w.stock > 0);

    // Apply the CORRECT cap (running balance)
    let remaining = totalCurrentStock;
    const correctResult = [];
    for (const w of positiveWarehouses) {
        if (remaining <= 0) break;
        const cappedStock = Math.min(w.stock, remaining);
        remaining -= cappedStock;
        if (cappedStock > 0) correctResult.push({ warehouse: w.name, stock: cappedStock });
    }

    const buggyTotal = buggyResult.reduce((s, w) => s + w.stock, 0);
    const isBuggy = buggyTotal > totalCurrentStock;

    allProductsInfo.push({
        name: product.name,
        currentStock: totalCurrentStock,
        warehouses: buggyResult.length,
        buggy: isBuggy
    });

    if (isBuggy) {
        buggyProducts.push({
            name: product.name,
            currentStock: totalCurrentStock,
            buggyDisplay: buggyResult,
            buggyTotal,
            correctDisplay: correctResult,
            warehouseCount: buggyResult.length
        });
    }
}

// 5. Print results
if (buggyProducts.length === 0) {
    console.log('✅ NO PRODUCTS AFFECTED');
    console.log('   No products in your database trigger the warehouse split bug.');
    console.log('   All warehouse stock calculations are consistent with currentStock.\n');
} else {
    console.log(`❌ FOUND ${buggyProducts.length} AFFECTED PRODUCT(S):\n`);
    console.log('─'.repeat(70));
    for (const p of buggyProducts) {
        console.log(`\nProduct:       ${p.name}`);
        console.log(`CurrentStock:  ${p.currentStock}`);
        console.log(`\n  BUGGY display (what sales modal shows):`);
        for (const w of p.buggyDisplay) {
            console.log(`    ${w.warehouse.padEnd(20)} ${w.stock} units`);
        }
        console.log(`    TOTAL SHOWN: ${p.buggyTotal}  ← WRONG (should be ${p.currentStock})`);
        console.log(`\n  CORRECT display (after fix):`);
        for (const w of p.correctDisplay) {
            console.log(`    ${w.warehouse.padEnd(20)} ${w.stock} units`);
        }
        console.log('─'.repeat(70));
    }
}

console.log('\n==============================================');
console.log(`  SUMMARY`);
console.log('==============================================');
console.log(`  Total products checked:    ${products.length}`);
console.log(`  Products with bug:         ${buggyProducts.length}`);
console.log(`  Products working fine:     ${products.length - buggyProducts.length}`);
console.log('==============================================\n');

db.close();
