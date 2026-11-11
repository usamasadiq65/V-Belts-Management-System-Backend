import prisma from './db';
import { Decimal } from '@prisma/client/runtime/library';

interface SingleProductInput {
    categoryId: string;
    subCategoryId?: string;
    prefix: string;
    size: number;
    price: number;
    lowThreshold: number;
    mediumThreshold: number;
    highThreshold: number;
}

interface RangeProductInput {
    categoryId: string;
    subCategoryId?: string;
    prefix: string;
    start: number;
    end: number;
    interval: number;
    price: number;
    lowThreshold: number;
    mediumThreshold: number;
    highThreshold: number;
}

function buildProductName(prefix: string, size: number): string {
    return `${prefix.trim()} ${size}`;
}

function buildLegacyCompactProductName(prefix: string, size: number): string {
    return `${prefix.trim()}${size}`;
}

/**
 * Single Mode: Creates one product row + stock_movement (IN) + updates current_stock
 */
export async function createSingleProduct(input: SingleProductInput) {
    const productName = buildProductName(input.prefix, input.size);
    const legacyCompactName = buildLegacyCompactProductName(input.prefix, input.size);

    // Check duplicate among both canonical and legacy names.
    const existingMatches = await prisma.product.findMany({
        where: { name: { in: [productName, legacyCompactName] } },
        select: { id: true, name: true, isActive: true, currentStock: true },
    });

    const activeMatch = existingMatches.find((p) => p.isActive);
    if (activeMatch) {
        throw new Error(`Product "${productName}" already exists.`);
    }

    const inactiveMatch = existingMatches.find((p) => p.name === productName)
        ?? existingMatches.find((p) => p.name === legacyCompactName);

    return prisma.$transaction(async (tx) => {
        if (inactiveMatch) {
            if (inactiveMatch.currentStock > 0) {
                throw new Error(`Cannot restore "${productName}" while stock is greater than 0.`);
            }

            return tx.product.update({
                where: { id: inactiveMatch.id },
                data: {
                    isActive: true,
                    name: productName,
                    baseName: input.prefix,
                    sizeValue: input.size,
                    price: new Decimal(input.price),
                    lowThreshold: input.lowThreshold,
                    mediumThreshold: input.mediumThreshold,
                    highThreshold: input.highThreshold,
                    categoryId: input.categoryId,
                    subCategoryId: input.subCategoryId || null,
                },
            });
        }

        const product = await tx.product.create({
            data: {
                name: productName,
                baseName: input.prefix,
                sizeValue: input.size,
                price: new Decimal(input.price),
                currentStock: 0,
                lowThreshold: input.lowThreshold,
                mediumThreshold: input.mediumThreshold,
                highThreshold: input.highThreshold,
                categoryId: input.categoryId,
                subCategoryId: input.subCategoryId || null,
            },
        });

        return product;
    });
}

interface TimingProductInput {
    categoryId: string;
    timingCode: string;
    price: number;
    lowThreshold: number;
    mediumThreshold: number;
    highThreshold: number;
}

/**
 * Timing Mode: Creates one product for a timing belt code (string name, no prefix/size integer).
 */
export async function createTimingProduct(input: TimingProductInput) {
    const existing = await prisma.product.findUnique({
        where: { name: input.timingCode },
        select: { id: true, isActive: true, currentStock: true },
    });

    if (existing?.isActive) {
        throw new Error(`Product "${input.timingCode}" already exists.`);
    }

    return prisma.$transaction(async (tx) => {
        if (existing) {
            if (existing.currentStock > 0) {
                throw new Error(`Cannot restore "${input.timingCode}" while stock is greater than 0.`);
            }

            return tx.product.update({
                where: { id: existing.id },
                data: {
                    isActive: true,
                    baseName: input.timingCode,
                    sizeValue: null,
                    price: new Decimal(input.price),
                    lowThreshold: input.lowThreshold,
                    mediumThreshold: input.mediumThreshold,
                    highThreshold: input.highThreshold,
                    categoryId: input.categoryId,
                    subCategoryId: null,
                },
            });
        }

        const product = await tx.product.create({
            data: {
                name: input.timingCode,
                baseName: input.timingCode,
                sizeValue: null,
                price: new Decimal(input.price),
                currentStock: 0,
                lowThreshold: input.lowThreshold,
                mediumThreshold: input.mediumThreshold,
                highThreshold: input.highThreshold,
                categoryId: input.categoryId,
            },
        });

        return product;
    });
}

/**
 * Range Mode: Generates size list from start → end with interval.
 * Creates product row per size + stock_movement per product.
 * All operations inside single DB transaction.
 * Validation: start <= end, interval > 0, no duplicate product names.
 */
export async function createRangeProducts(input: RangeProductInput) {
    if (input.start > input.end) {
        throw new Error('Start must be less than or equal to end.');
    }
    if (input.interval <= 0) {
        throw new Error('Interval must be greater than 0.');
    }

    // Generate sizes
    const sizes: number[] = [];
    for (let s = input.start; s <= input.end; s += input.interval) {
        sizes.push(s);
    }

    // Check for duplicates (active duplicates are blocked; inactive will be restored)
    const names = sizes.map((s) => buildProductName(input.prefix, s));
    const legacyCompactNames = sizes.map((s) => buildLegacyCompactProductName(input.prefix, s));
    const existingProducts = await prisma.product.findMany({
        where: { name: { in: [...names, ...legacyCompactNames] } },
        select: { id: true, name: true, isActive: true, currentStock: true },
    });

    const activeDupes = existingProducts.filter((p) => p.isActive);
    if (activeDupes.length > 0) {
        const dupes = activeDupes.map((p) => p.name).join(', ');
        throw new Error(`Duplicate product names found: ${dupes}`);
    }

    return prisma.$transaction(async (tx) => {
        const products = [];

        for (const size of sizes) {
            const productName = buildProductName(input.prefix, size);
            const legacyCompactName = buildLegacyCompactProductName(input.prefix, size);

            const inactiveMatch = existingProducts.find((p) => p.name === productName)
                ?? existingProducts.find((p) => p.name === legacyCompactName);

            if (inactiveMatch) {
                if (inactiveMatch.currentStock > 0) {
                    throw new Error(`Cannot restore "${productName}" while stock is greater than 0.`);
                }

                const restored = await tx.product.update({
                    where: { id: inactiveMatch.id },
                    data: {
                        isActive: true,
                        name: productName,
                        baseName: input.prefix,
                        sizeValue: size,
                        price: new Decimal(input.price),
                        lowThreshold: input.lowThreshold,
                        mediumThreshold: input.mediumThreshold,
                        highThreshold: input.highThreshold,
                        categoryId: input.categoryId,
                        subCategoryId: input.subCategoryId || null,
                    },
                });

                products.push(restored);
                continue;
            }

            const product = await tx.product.create({
                data: {
                    name: productName,
                    baseName: input.prefix,
                    sizeValue: size,
                    price: new Decimal(input.price),
                    currentStock: 0,
                    lowThreshold: input.lowThreshold,
                    mediumThreshold: input.mediumThreshold,
                    highThreshold: input.highThreshold,
                    categoryId: input.categoryId,
                    subCategoryId: input.subCategoryId || null,
                },
            });

            products.push(product);
        }

        return products;
    });
}
