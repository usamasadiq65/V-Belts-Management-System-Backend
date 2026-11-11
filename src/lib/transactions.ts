import prisma from './db';
import { Prisma } from '@prisma/client';

export function extractWarehouseFromReferenceType(referenceType?: string | null): string | null {
    if (!referenceType) return null;
    const colonIndex = referenceType.indexOf(':');
    if (colonIndex < 0) return null;
    const warehouse = referenceType.slice(colonIndex + 1).trim();
    return warehouse || null;
}

export async function getProductWarehouseStocks(
    productId: string,
    tx?: Prisma.TransactionClient,
): Promise<Array<{ warehouse: string; stock: number }>> {
    const db = tx || prisma;
    const movements = await db.stockMovement.findMany({
        where: { productId },
        select: {
            quantity: true,
            movementType: true,
            referenceType: true,
            referenceId: true,
        },
    });

    const purchaseIds = Array.from(new Set(
        movements
            .filter((m) => m.referenceType === 'purchase' && Boolean(m.referenceId))
            .map((m) => m.referenceId as string),
    ));

    const purchaseWarehouseMap = new Map<string, string>();
    if (purchaseIds.length > 0) {
        const purchases = await db.purchase.findMany({
            where: { id: { in: purchaseIds } },
            select: { id: true, warehouse: true },
        });
        for (const p of purchases) {
            purchaseWarehouseMap.set(p.id, p.warehouse);
        }
    }

    const has2ndFloor = await db.warehouse.findFirst({ where: { name: '2ND FLOOR' } });
    const defaultWarehouseName = has2ndFloor
        ? '2ND FLOOR'
        : (await db.warehouse.findFirst({ orderBy: { createdAt: 'asc' } }))?.name || '2ND FLOOR';

    const warehouseStock: { [warehouse: string]: number } = {};
    for (const m of movements) {
        let warehouse = extractWarehouseFromReferenceType(m.referenceType)
            || (m.referenceType === 'purchase' && m.referenceId ? purchaseWarehouseMap.get(m.referenceId) : null);

        if (!warehouse) {
            warehouse = defaultWarehouseName;
        }

        const qty = m.quantity;
        const change = (m.movementType === 'IN') ? qty : -qty;

        warehouseStock[warehouse] = (warehouseStock[warehouse] || 0) + change;
    }

    const product = await db.product.findUnique({
        where: { id: productId },
        select: { currentStock: true },
    });
    const totalCurrentStock = Number(product?.currentStock ?? 0);

    let negativeTotal = 0;
    const positiveWarehouses: { name: string; stock: number }[] = [];

    for (const [name, stock] of Object.entries(warehouseStock)) {
        if (stock < 0) {
            negativeTotal += Math.abs(stock);
        } else if (stock > 0) {
            positiveWarehouses.push({ name, stock });
        }
    }

    positiveWarehouses.sort((a, b) => b.stock - a.stock);

    for (const w of positiveWarehouses) {
        if (negativeTotal <= 0) break;
        const deduction = Math.min(w.stock, negativeTotal);
        w.stock -= deduction;
        negativeTotal -= deduction;
    }

    const result = positiveWarehouses
        .map((w) => {
            const cappedStock = Math.max(0, Math.min(w.stock, totalCurrentStock));
            return { warehouse: w.name, stock: cappedStock };
        })
        .filter((w) => w.stock > 0);

    return result;
}

export async function getAllProductsWarehouseStocksBatch(
    productIds?: string[],
    tx?: Prisma.TransactionClient,
): Promise<Map<string, Array<{ warehouse: string; stock: number }>>> {
    const db = tx || prisma;
    const whereMovements: any = productIds && productIds.length > 0 ? { productId: { in: productIds } } : {};

    const movements = await db.stockMovement.findMany({
        where: whereMovements,
        select: {
            productId: true,
            quantity: true,
            movementType: true,
            referenceType: true,
            referenceId: true,
        },
    });

    const purchaseIds = Array.from(new Set(
        movements
            .filter((m) => m.referenceType === 'purchase' && Boolean(m.referenceId))
            .map((m) => m.referenceId as string),
    ));

    const purchaseWarehouseMap = new Map<string, string>();
    if (purchaseIds.length > 0) {
        const purchases = await db.purchase.findMany({
            where: { id: { in: purchaseIds } },
            select: { id: true, warehouse: true },
        });
        for (const p of purchases) {
            purchaseWarehouseMap.set(p.id, p.warehouse);
        }
    }

    const has2ndFloor = await db.warehouse.findFirst({ where: { name: '2ND FLOOR' } });
    const defaultWarehouseName = has2ndFloor
        ? '2ND FLOOR'
        : (await db.warehouse.findFirst({ orderBy: { createdAt: 'asc' } }))?.name || '2ND FLOOR';

    const productWarehouseStockMap = new Map<string, Map<string, number>>();

    for (const m of movements) {
        let warehouse = extractWarehouseFromReferenceType(m.referenceType)
            || (m.referenceType === 'purchase' && m.referenceId ? purchaseWarehouseMap.get(m.referenceId) : null);

        if (!warehouse) {
            warehouse = defaultWarehouseName;
        }

        const qty = m.quantity;
        const change = (m.movementType === 'IN') ? qty : -qty;

        if (!productWarehouseStockMap.has(m.productId)) {
            productWarehouseStockMap.set(m.productId, new Map<string, number>());
        }
        const whMap = productWarehouseStockMap.get(m.productId)!;
        whMap.set(warehouse, (whMap.get(warehouse) ?? 0) + change);
    }

    const productsWhere: any = productIds && productIds.length > 0 ? { id: { in: productIds } } : {};
    const products = await db.product.findMany({
        where: productsWhere,
        select: { id: true, currentStock: true },
    });

    const resultMap = new Map<string, Array<{ warehouse: string; stock: number }>>();

    for (const product of products) {
        const whMap = productWarehouseStockMap.get(product.id);
        if (!whMap) continue;

        let negativeTotal = 0;
        const positiveWarehouses: { name: string; stock: number }[] = [];

        for (const [name, stock] of whMap.entries()) {
            if (stock < 0) {
                negativeTotal += Math.abs(stock);
            } else if (stock > 0) {
                positiveWarehouses.push({ name, stock });
            }
        }

        positiveWarehouses.sort((a, b) => b.stock - a.stock);

        for (const w of positiveWarehouses) {
            if (negativeTotal <= 0) break;
            const deduction = Math.min(w.stock, negativeTotal);
            w.stock -= deduction;
            negativeTotal -= deduction;
        }

        const totalCurrentStock = Number(product.currentStock ?? 0);
        const activeWarehouses = positiveWarehouses
            .map((w) => {
                const cappedStock = Math.max(0, Math.min(w.stock, totalCurrentStock));
                return { warehouse: w.name, stock: cappedStock };
            })
            .filter((w) => w.stock > 0);

        if (activeWarehouses.length > 0) {
            resultMap.set(product.id, activeWarehouses);
        }
    }

    return resultMap;
}


/**
 * Stock In: Insert stock_movement (IN) + Update product.current_stock += quantity
 * Uses transaction per development guidelines.
 */
export async function stockIn(productId: string, quantity: number, movementDate?: Date, warehouse?: string) {
    if (quantity <= 0) {
        throw new Error('Quantity must be greater than 0.');
    }

    const normalizedWarehouse = warehouse?.trim();

    return prisma.$transaction(async (tx) => {
        const product = await tx.product.findUnique({ where: { id: productId } });
        if (!product) throw new Error('Product not found.');
        if (!product.isActive) throw new Error('Product is inactive.');

        await tx.stockMovement.create({
            data: {
                productId,
                movementType: 'IN',
                quantity,
                referenceType: normalizedWarehouse ? `supplier:${normalizedWarehouse}` : 'supplier',
                movementDate: movementDate ?? new Date(),
            },
        });

        const updated = await tx.product.update({
            where: { id: productId },
            data: { currentStock: { increment: quantity } },
        });

        return updated;
    });
}

/**
 * Stock Out (Manual): Validate warehouse stock & overall stock >= quantity, then deduct.
 * Uses transaction + prevents negative stock.
 */
export async function stockOut(productId: string, quantity: number, movementDate?: Date, warehouse?: string) {
    if (quantity <= 0) {
        throw new Error('Quantity must be greater than 0.');
    }

    const normalizedWarehouse = warehouse?.trim();

    return prisma.$transaction(async (tx) => {
        const product = await tx.product.findUnique({ where: { id: productId } });
        if (!product) throw new Error('Product not found.');
        if (!product.isActive) throw new Error('Product is inactive.');

        // If backdating, validate against historical stock at that point in time
        const effectiveDate = movementDate ?? new Date();
        const isBackdated = movementDate && movementDate < new Date();

        let availableStock = product.currentStock;
        if (isBackdated) {
            const grouped = await tx.stockMovement.groupBy({
                by: ['movementType'],
                where: { productId, movementDate: { lte: effectiveDate } },
                _sum: { quantity: true },
            });
            const histIn = grouped.find((g) => g.movementType === 'IN')?._sum.quantity ?? 0;
            const histOut =
                (grouped.find((g) => g.movementType === 'OUT')?._sum.quantity ?? 0) +
                (grouped.find((g) => g.movementType === 'ADJUSTMENT')?._sum.quantity ?? 0);
            availableStock = histIn - histOut;
        }

        if (availableStock < quantity) {
            const dateLabel = isBackdated
                ? effectiveDate.toDateString()
                : 'now';
            throw new Error(
                `Insufficient stock on ${dateLabel}. Available: ${availableStock}, Requested: ${quantity}`
            );
        }

        // Validate warehouse-specific stock limit
        if (normalizedWarehouse) {
            const warehouseStocks = await getProductWarehouseStocks(productId, tx);
            const targetWarehouse = warehouseStocks.find(
                (w) => w.warehouse.trim().toLowerCase() === normalizedWarehouse.toLowerCase()
            );
            const warehouseAvailable = targetWarehouse?.stock ?? 0;
            if (warehouseAvailable < quantity) {
                throw new Error(
                    `Cannot stock out ${quantity} units from ${normalizedWarehouse}. Only ${warehouseAvailable} unit(s) available in this warehouse.`
                );
            }
        }

        await tx.stockMovement.create({
            data: {
                productId,
                movementType: 'OUT',
                quantity,
                referenceType: normalizedWarehouse ? `manual:${normalizedWarehouse}` : 'manual',
                movementDate: effectiveDate,
            },
        });

        const updated = await tx.product.update({
            where: { id: productId },
            data: { currentStock: { decrement: quantity } },
        });

        return updated;
    });
}

/**
 * Sale Transaction: Create sale + sale_items + stock_movements (OUT) + update product stocks.
 * All in single transaction. Copies unit_price at time of sale.
 */
interface SaleItemInput {
    productId: string;
    quantity: number;
    unitPrice: number;
    pricingMode?: string;
    priceInput?: number;
    warehouse?: string;
}

function buildCashReceiptDescription(receiptNumber: number, amount: number): string {
    const safeAmount = Number.isFinite(amount) ? amount : 0;
    return `Receipt #${receiptNumber} — Payment Received — Cash (Payment Rs. ${safeAmount.toFixed(2)})`;
}

export async function createSale(
    customerName: string,
    items: SaleItemInput[],
    saleDate?: Date,
    manualInvoiceNumber?: number,
    warehouse?: string,
    cashCustomerName?: string | null,
    cashCustomerCity?: string | null,
    cashCustomerPhone?: string | null,
) {
    if (!items.length) {
        throw new Error('Sale must have at least one item.');
    }

    const normalizedItems = items.map((item) => {
        const quantity = Number(item.quantity);
        if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isInteger(quantity)) {
            throw new Error('Each item quantity must be a positive integer.');
        }

        const unitPrice = Number(item.unitPrice);
        if (!Number.isFinite(unitPrice) || unitPrice < 0) {
            throw new Error('Each item unitPrice must be a valid number.');
        }

        const priceInput = item.priceInput == null ? unitPrice : Number(item.priceInput);
        if (!Number.isFinite(priceInput) || priceInput < 0) {
            throw new Error('Each item priceInput must be a valid number.');
        }

        return {
            productId: item.productId,
            quantity,
            unitPrice,
            pricingMode: item.pricingMode ?? 'piece',
            priceInput,
            warehouse: item.warehouse,
        };
    });

    // Find customer by name for ledger entry
    const customer = await prisma.customer.findFirst({ where: { name: customerName } });
    const isCashSaleCustomer = customerName.trim().toLowerCase() === 'cash sale';
    const effectiveSaleDate = saleDate ?? new Date();

    return prisma.$transaction(async (tx) => {
        // Validate all products and stock
        let totalAmount = 0;
        const itemsData: Array<{
            productId: string;
            quantity: number;
            unitPrice: number;
            subtotal: number;
            pricingMode: string;
            priceInput: number;
            warehouse?: string;
        }> = [];

        const requestedQtyByProduct = new Map<string, number>();
        normalizedItems.forEach((item) => {
            const prev = requestedQtyByProduct.get(item.productId) ?? 0;
            requestedQtyByProduct.set(item.productId, prev + item.quantity);
        });

        const productIds = Array.from(requestedQtyByProduct.keys());
        const products = await tx.product.findMany({ where: { id: { in: productIds } } });
        const productById = new Map(products.map((product) => [product.id, product]));

        for (const [productId, requestedQty] of requestedQtyByProduct.entries()) {
            const product = productById.get(productId);
            if (!product) throw new Error(`Product ${productId} not found.`);
            if (!product.isActive) throw new Error(`Product ${product.name} is inactive.`);
            if (product.currentStock < requestedQty) {
                throw new Error(`Insufficient stock for ${product.name}. Available: ${product.currentStock}, Requested: ${requestedQty}`);
            }
        }

        // Validate warehouse-specific stock for items with warehouse specified
        const requestedByProductWh = new Map<string, number>();
        normalizedItems.forEach((item) => {
            const wh = item.warehouse?.trim() || warehouse?.trim();
            if (wh) {
                const key = `${item.productId}:::${wh.toLowerCase()}`;
                const prev = requestedByProductWh.get(key) ?? 0;
                requestedByProductWh.set(key, prev + item.quantity);
            }
        });

        for (const [key, reqQty] of requestedByProductWh.entries()) {
            const [pId, whNameLower] = key.split(':::');
            const product = productById.get(pId);
            const whStocks = await getProductWarehouseStocks(pId, tx);
            const targetWh = whStocks.find(w => w.warehouse.trim().toLowerCase() === whNameLower);
            const availableInWh = targetWh?.stock ?? 0;
            if (availableInWh < reqQty) {
                const displayWh = targetWh?.warehouse || whNameLower.toUpperCase();
                throw new Error(`Insufficient stock in ${displayWh} for ${product?.name ?? 'product'}. Available: ${availableInWh}, Requested: ${reqQty}`);
            }
        }

        for (const item of normalizedItems) {
            const subtotal = item.unitPrice * item.quantity;
            totalAmount += subtotal;

            itemsData.push({
                productId: item.productId,
                quantity: item.quantity,
                unitPrice: item.unitPrice,
                subtotal,
                pricingMode: item.pricingMode ?? 'piece',
                priceInput: item.priceInput,
                warehouse: item.warehouse,
            });
        }

        let invoiceNumber: number;
        if (manualInvoiceNumber != null) {
            if (!Number.isInteger(manualInvoiceNumber) || manualInvoiceNumber <= 0) {
                throw new Error('invoiceNumber must be a positive integer');
            }
            const duplicateManual = await tx.sale.findFirst({
                where: {
                    customerName,
                    invoiceNumber: manualInvoiceNumber,
                },
                select: { id: true },
            });
            if (duplicateManual) {
                throw new Error(`Invoice #${manualInvoiceNumber} already exists for ${customerName}`);
            }
            invoiceNumber = manualInvoiceNumber;
        } else {
            const existing = await tx.sale.findMany({
                where: { customerName },
                select: { invoiceNumber: true },
            });
            const used = new Set(
                existing
                    .map((row) => Number(row.invoiceNumber))
                    .filter((n) => Number.isInteger(n) && n > 0),
            );
            let next = 1;
            while (used.has(next)) next += 1;
            invoiceNumber = next;
        }

        const duplicateInvoice = await tx.sale.findFirst({
            where: {
                customerName,
                invoiceNumber,
            },
            select: { id: true },
        });
        if (duplicateInvoice) {
            throw new Error(`Invoice #${invoiceNumber} already exists for ${customerName}`);
        }

        const uniqueWarehouses = Array.from(new Set(itemsData.map(item => item.warehouse?.trim()).filter(Boolean)));
        const derivedWarehouse = warehouse?.trim() || uniqueWarehouses.join(', ');

        // Create sale
        const sale = await tx.sale.create({
            data: {
                saleDate: effectiveSaleDate,
                customerName,
                cashCustomerName: cashCustomerName ? cashCustomerName.trim() : null,
                cashCustomerCity: cashCustomerCity ? cashCustomerCity.trim() : null,
                cashCustomerPhone: cashCustomerPhone ? cashCustomerPhone.trim() : null,
                totalAmount,
                invoiceNumber,
                warehouse: derivedWarehouse || null,
                modeOfSale: 'local',
            },
        });

        let nextSerialNo = 1;

        // Create sale_items + stock_movements + update stocks
        for (const item of itemsData) {
            await tx.saleItem.create({
                data: {
                    saleId: sale.id,
                    productId: item.productId,
                    quantity: item.quantity,
                    unitPrice: item.unitPrice,
                    subtotal: item.subtotal,
                    pricingMode: item.pricingMode,
                    priceInput: item.priceInput,
                    serialNo: nextSerialNo++,
                    warehouse: item.warehouse?.trim() || null,
                },
            });

            const itemWarehouse = item.warehouse || warehouse;
            await tx.stockMovement.create({
                data: {
                    productId: item.productId,
                    movementType: 'OUT',
                    quantity: item.quantity,
                    referenceType: itemWarehouse?.trim() ? `sale:${itemWarehouse.trim()}` : 'sale',
                    referenceId: sale.id,
                    movementDate: new Date(),
                },
            });

            await tx.product.update({
                where: { id: item.productId },
                data: { currentStock: { decrement: item.quantity } },
            });
        }

        // Return sale with items
        const fullSale = await tx.sale.findUnique({
            where: { id: sale.id },
            include: {
                items: {
                    include: { product: true },
                },
            },
        });

        // Auto-create linked ledger CREDIT entry for the sale
        if (customer) {
            await tx.ledgerEntry.create({
                data: {
                    customerId: customer.id,
                    customerName,
                    description: `Invoice #${invoiceNumber} — Sale`,
                    entryType: 'CREDIT',
                    debit: 0,
                    credit: totalAmount,
                    entryDate: effectiveSaleDate,
                    saleId: sale.id,
                },
            });
        }

        if (customer && isCashSaleCustomer) {
            const receiptCount = await tx.paymentReceipt.count({ where: { customerId: customer.id } });
            const receiptNumber = receiptCount + 1;

            const receipt = await tx.paymentReceipt.create({
                data: {
                    customerId: customer.id,
                    customerName,
                    paymentMethod: 'CASH',
                    amount: totalAmount,
                    discountAmount: 0,
                    receiptNumber,
                    receiptDate: effectiveSaleDate,
                    saleId: sale.id,
                },
            });

            await tx.ledgerEntry.create({
                data: {
                    customerId: customer.id,
                    customerName,
                    description: buildCashReceiptDescription(receiptNumber, totalAmount),
                    entryType: 'DEBIT',
                    debit: totalAmount,
                    credit: 0,
                    entryDate: effectiveSaleDate,
                    paymentReceiptId: receipt.id,
                },
            });
        }

        return fullSale;
    });
}

interface PurchaseItemInput {
    productId: string;
    quantity: number;
    unitPrice: number;
    pricingMode?: string;
    priceInput?: number;
    warehouse?: string;
}

export async function createPurchase(
    vendorName: string,
    warehouse: string,
    items: PurchaseItemInput[],
    purchaseDate?: Date,
    manualInvoiceNumber?: number,
    remarks?: string,
    modeOfPurchase?: string,
    bookingNo?: number,
    bookingCompany?: string,
) {
    if (!items.length) {
        throw new Error('Purchase must have at least one item.');
    }
    if (!vendorName?.trim()) {
        throw new Error('vendorName is required.');
    }
    if (!warehouse?.trim()) {
        throw new Error('warehouse is required.');
    }

    return prisma.$transaction(async (tx) => {
        const vendor = await tx.vendor.findFirst({ where: { name: vendorName } });

        let totalAmount = 0;
        const itemsData: Array<{
            productId: string;
            quantity: number;
            unitPrice: number;
            subtotal: number;
            pricingMode: string;
            priceInput: number;
            warehouse?: string;
        }> = [];

        for (const item of items) {
            const product = await tx.product.findUnique({ where: { id: item.productId } });
            if (!product) throw new Error(`Product ${item.productId} not found.`);
            if (!product.isActive) throw new Error(`Product ${product.name} is inactive.`);

            const quantity = Number(item.quantity);
            if (!Number.isFinite(quantity) || quantity <= 0) {
                throw new Error('Each item quantity must be greater than 0.');
            }

            const unitPrice = Number(item.unitPrice);
            if (!Number.isFinite(unitPrice) || unitPrice < 0) {
                throw new Error('Each item unitPrice must be a valid number.');
            }

            const subtotal = unitPrice * quantity;
            totalAmount += subtotal;

            itemsData.push({
                productId: item.productId,
                quantity,
                unitPrice,
                subtotal,
                pricingMode: item.pricingMode ?? 'piece',
                priceInput: item.priceInput ?? unitPrice,
                warehouse: item.warehouse,
            });
        }

        let invoiceNumber: number;
        if (manualInvoiceNumber != null) {
            if (!Number.isInteger(manualInvoiceNumber) || manualInvoiceNumber <= 0) {
                throw new Error('invoiceNumber must be a positive integer');
            }
            const duplicateManual = await tx.purchase.findFirst({
                where: {
                    vendorName,
                    invoiceNumber: manualInvoiceNumber,
                },
                select: { id: true },
            });
            if (duplicateManual) {
                throw new Error(`Invoice #${manualInvoiceNumber} already exists for ${vendorName}`);
            }
            invoiceNumber = manualInvoiceNumber;
        } else {
            const existing = await tx.purchase.findMany({
                where: { vendorName },
                select: { invoiceNumber: true },
            });
            const used = new Set(
                existing
                    .map((row) => Number(row.invoiceNumber))
                    .filter((n) => Number.isInteger(n) && n > 0),
            );
            let next = 1;
            while (used.has(next)) next += 1;
            invoiceNumber = next;
        }

        const purchase = await tx.purchase.create({
            data: {
                purchaseDate: purchaseDate ?? new Date(),
                vendorName,
                warehouse,
                totalAmount,
                invoiceNumber,
                remarks: remarks || null,
                modeOfPurchase: modeOfPurchase || 'local',
                bookingNo: bookingNo ?? null,
                bookingCompany: bookingCompany || null,
            },
        });

        for (const item of itemsData) {
            await tx.purchaseItem.create({
                data: {
                    purchaseId: purchase.id,
                    productId: item.productId,
                    quantity: item.quantity,
                    unitPrice: item.unitPrice,
                    subtotal: item.subtotal,
                    pricingMode: item.pricingMode,
                    priceInput: item.priceInput,
                    warehouse: item.warehouse?.trim() || null,
                },
            });

            const itemWarehouse = item.warehouse || warehouse;
            await tx.stockMovement.create({
                data: {
                    productId: item.productId,
                    movementType: 'IN',
                    quantity: item.quantity,
                    referenceType: itemWarehouse?.trim() ? `purchase:${itemWarehouse.trim()}` : 'purchase',
                    referenceId: purchase.id,
                    movementDate: purchaseDate ?? new Date(),
                },
            });

            await tx.product.update({
                where: { id: item.productId },
                data: { currentStock: { increment: item.quantity } },
            });
        }

        if (vendor) {
            await tx.purchaseLedgerEntry.create({
                data: {
                    vendorId: vendor.id,
                    vendorName,
                    description: `Invoice #${invoiceNumber} — Purchase`,
                    entryType: 'CREDIT',
                    debit: 0,
                    credit: totalAmount,
                    entryDate: purchaseDate ?? new Date(),
                    purchaseId: purchase.id,
                },
            });

            if (vendorName.trim().toLowerCase() === 'cash purchase') {
                const lastReceipt = await tx.vendorPaymentReceipt.findFirst({ orderBy: { receiptNumber: 'desc' } });
                const nextReceiptNumber = (lastReceipt?.receiptNumber ?? 0) + 1;

                const receipt = await tx.vendorPaymentReceipt.create({
                    data: {
                        receiptNumber: nextReceiptNumber,
                        receiptDate: purchaseDate ?? new Date(),
                        vendorId: vendor.id,
                        vendorName,
                        paymentMethod: 'CASH',
                        amount: totalAmount,
                    },
                });

                await tx.purchaseLedgerEntry.create({
                    data: {
                        vendorId: vendor.id,
                        vendorName,
                        description: `Vendor Receipt #${nextReceiptNumber} — Payment Made — Cash (Payment Rs. ${totalAmount.toFixed(2)})`,
                        entryType: 'DEBIT',
                        debit: totalAmount,
                        credit: 0,
                        entryDate: purchaseDate ?? new Date(),
                        vendorPaymentId: receipt.id,
                    },
                });
            }
        }

        return tx.purchase.findUnique({
            where: { id: purchase.id },
            include: {
                items: {
                    include: { product: true },
                },
            },
        });
    });
}
