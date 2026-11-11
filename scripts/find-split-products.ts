/**
 * DIAGNOSTIC SCRIPT: Find products where warehouse stock sum > currentStock
 * Run from: d:\Amam-latest\app\backend
 * Command:  npx ts-node scripts/find-split-products.ts
 */

import prisma from '../src/lib/db';

function extractWarehouse(referenceType?: string | null): string | null {
    if (!referenceType) return null;
    const colonIndex = referenceType.indexOf(':');
    if (colonIndex < 0) return null;
    const warehouse = referenceType.slice(colonIndex + 1).trim();
    return warehouse || null;
}

async function main() {
    console.log('\n==============================================');
    console.log('  WAREHOUSE SPLIT BUG DIAGNOSTIC');
    console.log('==============================================\n');

    // 1. Get all active products with stock > 0
    const products = await prisma.product.findMany({
        where: { isActive: true, currentStock: { gt: 0 } },
        select: { id: true, name: true, currentStock: true },
        orderBy: { name: 'asc' },
    });

    console.log(`Checking ${products.length} products with stock > 0...\n`);

    // 2. Get default warehouse
    const has2ndFloor = await prisma.warehouse.findFirst({ where: { name: '2ND FLOOR' } });
    const defaultWarehouse = has2ndFloor
        ? '2ND FLOOR'
        : (await prisma.warehouse.findFirst({ orderBy: { createdAt: 'asc' } }))?.name || '2ND FLOOR';

    console.log(`Default warehouse (fallback): ${defaultWarehouse}\n`);

    // 3. Get all purchases for warehouse lookup
    const allPurchases = await prisma.purchase.findMany({ select: { id: true, warehouse: true } });
    const purchaseWarehouseMap = new Map<string, string>();
    for (const p of allPurchases) purchaseWarehouseMap.set(p.id, p.warehouse);

    const buggyProducts: any[] = [];

    // 4. Check each product
    for (const product of products) {
        const movements = await prisma.stockMovement.findMany({
            where: { productId: product.id },
            select: { quantity: true, movementType: true, referenceType: true, referenceId: true },
        });

        // Compute per-warehouse net stock
        const warehouseStock: Record<string, number> = {};
        for (const m of movements) {
            let warehouse = extractWarehouse(m.referenceType)
                || (m.referenceType === 'purchase' && m.referenceId ? purchaseWarehouseMap.get(m.referenceId) : null)
                || defaultWarehouse;

            const change = m.movementType === 'IN' ? m.quantity : -m.quantity;
            warehouseStock[warehouse] = (warehouseStock[warehouse] || 0) + change;
        }

        // Separate positive and negative
        let negativeTotal = 0;
        const positiveWarehouses: { name: string; stock: number }[] = [];
        for (const [name, stock] of Object.entries(warehouseStock)) {
            if (stock < 0) negativeTotal += Math.abs(stock);
            else if (stock > 0) positiveWarehouses.push({ name, stock });
        }

        positiveWarehouses.sort((a, b) => b.stock - a.stock);

        for (const w of positiveWarehouses) {
            if (negativeTotal <= 0) break;
            const deduction = Math.min(w.stock, negativeTotal);
            w.stock -= deduction;
            negativeTotal -= deduction;
        }

        const totalCurrentStock = Number(product.currentStock);

        // BUGGY result (current code)
        const buggyResult = positiveWarehouses
            .map(w => ({ warehouse: w.name, stock: Math.max(0, Math.min(w.stock, totalCurrentStock)) }))
            .filter(w => w.stock > 0);

        // CORRECT result (fixed code)
        let remaining = totalCurrentStock;
        const correctResult: { warehouse: string; stock: number }[] = [];
        for (const w of positiveWarehouses) {
            if (remaining <= 0) break;
            const cappedStock = Math.min(w.stock, remaining);
            remaining -= cappedStock;
            if (cappedStock > 0) correctResult.push({ warehouse: w.name, stock: cappedStock });
        }

        const buggyTotal = buggyResult.reduce((s, w) => s + w.stock, 0);

        if (buggyTotal > totalCurrentStock) {
            buggyProducts.push({
                name: product.name,
                currentStock: totalCurrentStock,
                buggyResult,
                buggyTotal,
                correctResult,
            });
        }
    }

    // 5. Print results
    if (buggyProducts.length === 0) {
        console.log('✅  NO PRODUCTS AFFECTED');
        console.log('    No products in your database trigger the warehouse split bug.');
        console.log('    All warehouse calculations are consistent with currentStock.\n');
    } else {
        console.log(`❌  FOUND ${buggyProducts.length} AFFECTED PRODUCT(S):\n`);
        console.log('─'.repeat(70));
        for (const p of buggyProducts) {
            console.log(`\nProduct:      ${p.name}`);
            console.log(`CurrentStock: ${p.currentStock}`);
            console.log(`\n  BUGGY (what sales modal shows now):`);
            for (const w of p.buggyResult) {
                console.log(`    ${w.warehouse.padEnd(20)} ${w.stock} units`);
            }
            console.log(`    TOTAL = ${p.buggyTotal}  ← WRONG (should be ${p.currentStock})`);
            console.log(`\n  CORRECT (after fix):`);
            for (const w of p.correctResult) {
                console.log(`    ${w.warehouse.padEnd(20)} ${w.stock} units`);
            }
            console.log('─'.repeat(70));
        }
    }

    console.log('\n==============================================');
    console.log('  SUMMARY');
    console.log('==============================================');
    console.log(`  Total products checked:  ${products.length}`);
    console.log(`  Products with bug:       ${buggyProducts.length}`);
    console.log(`  Products fine:           ${products.length - buggyProducts.length}`);
    console.log('==============================================\n');

    await prisma.$disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
