import prisma from './db';

/**
 * Reports module — supports date range filtering.
 * Uses aggregated queries per development guidelines.
 * Never loads full ledger in memory.
 */

export async function getDailyStockIn(from: Date, to: Date) {
    return prisma.stockMovement.groupBy({
        by: ['movementDate'],
        where: {
            movementType: 'IN',
            movementDate: { gte: from, lte: to },
        },
        _sum: { quantity: true },
        orderBy: { movementDate: 'asc' },
    });
}

export async function getDailyStockOut(from: Date, to: Date) {
    return prisma.stockMovement.groupBy({
        by: ['movementDate'],
        where: {
            movementType: 'OUT',
            movementDate: { gte: from, lte: to },
        },
        _sum: { quantity: true },
        orderBy: { movementDate: 'asc' },
    });
}

export async function getDailyRevenue(from: Date, to: Date) {
    return prisma.sale.groupBy({
        by: ['saleDate'],
        where: {
            saleDate: { gte: from, lte: to },
        },
        _sum: { totalAmount: true },
        orderBy: { saleDate: 'asc' },
    });
}

export async function getStockMovementBreakdown(from: Date, to: Date) {
    return prisma.stockMovement.findMany({
        where: {
            movementDate: { gte: from, lte: to },
        },
        select: {
            id: true,
            movementType: true,
            quantity: true,
            movementDate: true,
            referenceType: true,
            product: {
                select: { id: true, name: true },
            },
        },
        orderBy: { movementDate: 'desc' },
        take: 500,
    });
}

export async function getReportSummary(from: Date, to: Date) {
    const [totalRevenue, totalStockIn, totalStockOut] = await Promise.all([
        prisma.sale.aggregate({
            where: { saleDate: { gte: from, lte: to } },
            _sum: { totalAmount: true },
        }),
        prisma.stockMovement.aggregate({
            where: { movementType: 'IN', movementDate: { gte: from, lte: to } },
            _sum: { quantity: true },
        }),
        prisma.stockMovement.aggregate({
            where: { movementType: 'OUT', movementDate: { gte: from, lte: to } },
            _sum: { quantity: true },
        }),
    ]);

    return {
        totalRevenue: totalRevenue._sum.totalAmount || 0,
        totalStockIn: totalStockIn._sum.quantity || 0,
        totalStockOut: totalStockOut._sum.quantity || 0,
    };
}

export async function getTopSellingProducts(from: Date, to: Date, limit = 10) {
    const results = await prisma.saleItem.groupBy({
        by: ['productId'],
        where: {
            sale: { saleDate: { gte: from, lte: to } },
        },
        _sum: { quantity: true, subtotal: true },
        orderBy: { _sum: { quantity: 'desc' } },
        take: limit,
    });

    // Enrich with product names
    const productIds = results.map((r) => r.productId);
    const products = await prisma.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true, name: true },
    });

    const productMap = new Map(products.map((p) => [p.id, p.name]));

    return results.map((r) => ({
        productId: r.productId,
        productName: productMap.get(r.productId) || 'Unknown',
        totalQuantity: r._sum.quantity || 0,
        totalRevenue: r._sum.subtotal || 0,
    }));
}

export async function getLowStockProducts(limit = 20) {
    return prisma.product.findMany({
        where: {
            isActive: true,
            currentStock: { lte: prisma.product.fields?.lowThreshold as any },
        },
        select: {
            id: true,
            name: true,
            currentStock: true,
            lowThreshold: true,
            mediumThreshold: true,
            highThreshold: true,
            category: { select: { name: true } },
        },
        orderBy: { currentStock: 'asc' },
        take: limit,
    });
}
