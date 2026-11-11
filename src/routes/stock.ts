import { safeClientError } from '../lib/safeClientError';
import { Router, Request, Response } from 'express';
import PDFDocument from 'pdfkit';
import { Prisma } from '@prisma/client';
import { stockIn, stockOut, getProductWarehouseStocks } from '../lib/transactions';
import prisma from '../lib/db';
import { drawPdfFooter, drawPdfLetterhead, resolvePdfTheme, getPdfColors } from '../lib/pdf-branding';

const router = Router();

function parseSubCategoryWithSizeKey(raw: string | undefined) {
    if (!raw) return null;
    const [subCategoryId, sizeRaw] = raw.split('|');
    const sizeValue = Number(sizeRaw);
    if (!subCategoryId || Number.isNaN(sizeValue)) return null;
    return { subCategoryId, sizeValue };
}

function applyDateRange(where: any, field: 'saleDate' | 'returnDate', from?: string, to?: string) {
    if (!from && !to) return;
    where[field] = {};
    if (from) where[field].gte = new Date(from);
    if (to) {
        const end = new Date(to);
        end.setHours(23, 59, 59, 999);
        where[field].lte = end;
    }
}

function extractWarehouseFromReferenceType(referenceType?: string | null) {
    if (!referenceType) return null;
    const colonIndex = referenceType.indexOf(':');
    if (colonIndex < 0) return null;
    const warehouse = referenceType.slice(colonIndex + 1).trim();
    return warehouse || null;
}

async function appendPurchaseWarehouseSearch(where: any, search?: string) {
    const query = search?.trim();
    if (!query) return;

    const terms = query.split(/\s+/).filter(Boolean);
    if (terms.length === 0) return;

    const purchaseWhere: Prisma.PurchaseWhereInput = terms.length === 1
        ? { warehouse: { contains: terms[0] } }
        : {
            AND: terms.map((term) => ({
                warehouse: { contains: term },
            })),
        };

    const purchases = await prisma.purchase.findMany({
        where: purchaseWhere,
        select: { id: true },
        take: 5000,
    });

    if (purchases.length === 0) return;

    const purchaseIds = purchases.map((purchase) => purchase.id);
    if (!Array.isArray(where.AND)) return;

    const searchBlock = where.AND.find((entry: any) => Array.isArray(entry?.OR));
    if (!searchBlock) return;

    searchBlock.OR.push({
        AND: [
            { referenceType: 'purchase' },
            { referenceId: { in: purchaseIds } },
        ],
    });
}

function buildStockMovementWhere(req: Request) {
    const productId = req.query.productId as string | undefined;
    const type = req.query.type as string | undefined;
    const dateFrom = req.query.dateFrom as string | undefined;
    const dateTo = req.query.dateTo as string | undefined;
    const search = req.query.search as string | undefined;
    const categoryId = req.query.categoryId as string | undefined;
    const subCategoryId = req.query.subCategoryId as string | undefined;
    const sizeValueRaw = req.query.sizeValue as string | undefined;
    const subCategoryWithSize = req.query.subCategoryWithSize as string | undefined;

    const where: any = {};
    const productWhere: any = {};

    if (productId) where.productId = productId;
    if (type) where.movementType = type;

    if (dateFrom || dateTo) {
        where.movementDate = {};
        if (dateFrom) where.movementDate.gte = new Date(dateFrom);
        if (dateTo) {
            const end = new Date(dateTo);
            end.setHours(23, 59, 59, 999);
            where.movementDate.lte = end;
        }
    }

    if (categoryId) productWhere.categoryId = categoryId;

    let effectiveSubCategoryId = subCategoryId;
    let effectiveSizeValue = sizeValueRaw ? Number(sizeValueRaw) : undefined;

    if (subCategoryWithSize) {
        const [scId, size] = subCategoryWithSize.split('|');
        if (scId) effectiveSubCategoryId = scId;
        if (size && !Number.isNaN(Number(size))) effectiveSizeValue = Number(size);
    }

    if (effectiveSubCategoryId) productWhere.subCategoryId = effectiveSubCategoryId;
    if (effectiveSizeValue != null && !Number.isNaN(effectiveSizeValue)) productWhere.sizeValue = effectiveSizeValue;

    if (Object.keys(productWhere).length > 0) {
        where.product = { is: productWhere };
    }

    if (search?.trim()) {
        const terms = search.trim().split(/\s+/).filter(Boolean);
        const productNameCondition = terms.length === 1
            ? { name: { contains: terms[0] } }
            : { AND: terms.map((term) => ({ name: { contains: term } })) };
        const referenceCondition = terms.length === 1
            ? { referenceType: { contains: terms[0] } }
            : { AND: terms.map((term) => ({ referenceType: { contains: term } })) };

        where.AND = [
            ...(where.AND ?? []),
            {
                OR: [
                    { product: { is: productNameCondition } },
                    referenceCondition,
                ],
            },
        ];
    }

    return where;
}

// GET customers who bought selected sub-category+size in date range
router.get('/sale-record/customers', async (req: Request, res: Response) => {
    try {
        const subCategoryWithSize = req.query.subCategoryWithSize as string | undefined;
        const from = req.query.from as string | undefined;
        const to = req.query.to as string | undefined;

        if (!subCategoryWithSize) {
            const saleWhere: any = {};
            applyDateRange(saleWhere, 'saleDate', from, to);

            const sales = await prisma.sale.findMany({
                where: saleWhere,
                select: { customerName: true },
                distinct: ['customerName'],
                orderBy: { customerName: 'asc' },
            });

            const customerNames = sales.map((sale) => sale.customerName).filter(Boolean);
            const customerRows = customerNames.length > 0
                ? await prisma.customer.findMany({
                    where: { name: { in: customerNames } },
                    select: { id: true, name: true, customerNumber: true },
                })
                : [];

            const byName = new Map(customerRows.map((customer) => [customer.name, customer]));

            const customers = customerNames.map((name) => {
                const customer = byName.get(name);
                return {
                    id: customer?.id ?? `name:${name}`,
                    name,
                    customerNumber: customer?.customerNumber ?? null,
                };
            });

            return res.json({ customers });
        }

        const parsed = parseSubCategoryWithSizeKey(subCategoryWithSize);
        if (!parsed) {
            return res.status(400).json({ error: 'subCategoryWithSize is required (format: subCategoryId|size)' });
        }

        const matchingProducts = await prisma.product.findMany({
            where: {
                subCategoryId: parsed.subCategoryId,
                sizeValue: parsed.sizeValue,
            },
            select: {
                id: true,
                name: true,
                sizeValue: true,
                subCategory: { select: { id: true, prefix: true } },
            },
        });

        if (matchingProducts.length === 0) {
            return res.json({
                customers: [],
                productMeta: {
                    subCategoryId: parsed.subCategoryId,
                    sizeValue: parsed.sizeValue,
                    count: 0,
                },
            });
        }

        const productIds = matchingProducts.map((p) => p.id);

        const saleWhere: any = {
            items: {
                some: {
                    productId: { in: productIds },
                },
            },
        };
        applyDateRange(saleWhere, 'saleDate', from, to);

        const sales = await prisma.sale.findMany({
            where: saleWhere,
            select: { customerName: true },
            distinct: ['customerName'],
            orderBy: { customerName: 'asc' },
        });

        const customerNames = sales.map((sale) => sale.customerName).filter(Boolean);
        const customerRows = customerNames.length > 0
            ? await prisma.customer.findMany({
                where: { name: { in: customerNames } },
                select: { id: true, name: true, customerNumber: true },
            })
            : [];

        const byName = new Map(customerRows.map((customer) => [customer.name, customer]));

        const customers = customerNames.map((name) => {
            const customer = byName.get(name);
            return {
                id: customer?.id ?? `name:${name}`,
                name,
                customerNumber: customer?.customerNumber ?? null,
            };
        });

        res.json({
            customers,
            productMeta: {
                subCategoryId: parsed.subCategoryId,
                subCategoryPrefix: matchingProducts[0]?.subCategory?.prefix ?? null,
                sizeValue: parsed.sizeValue,
                count: matchingProducts.length,
            },
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET distinct cash sale customers (name, city, phone) optionally filtered by date range
router.get('/sale-record/cash-customers', async (req: Request, res: Response) => {
    try {
        const from = req.query.from as string | undefined;
        const to = req.query.to as string | undefined;

        const saleWhere: any = {
            customerName: 'CASH SALE',
            OR: [
                { cashCustomerName: { not: null } },
                { cashCustomerCity: { not: null } },
                { cashCustomerPhone: { not: null } },
            ],
        };
        applyDateRange(saleWhere, 'saleDate', from, to);

        const sales = await prisma.sale.findMany({
            where: saleWhere,
            select: {
                cashCustomerName: true,
                cashCustomerCity: true,
                cashCustomerPhone: true,
            },
            take: 5000,
            orderBy: { saleDate: 'desc' },
        });

        const seen = new Set<string>();
        const cashCustomers: Array<{ id: string; label: string }> = [];

        for (const sale of sales) {
            const name = sale.cashCustomerName?.trim() || '';
            const city = sale.cashCustomerCity?.trim() || '';
            const phone = sale.cashCustomerPhone?.trim() || '';
            if (!name && !city && !phone) continue;

            const key = `${name}|${city}|${phone}`;
            if (seen.has(key)) continue;
            seen.add(key);

            const details = [name, city, phone].filter(Boolean).join(' · ');
            cashCustomers.push({
                id: key,
                label: details,
            });
        }

        cashCustomers.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));

        res.json({ cashCustomers });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

function applyCashCustomerFilter(where: any, cashCustomerRaw?: string) {
    const cashCustomer = cashCustomerRaw?.trim();
    if (!cashCustomer) return;

    if (cashCustomer.includes('|')) {
        const parts = cashCustomer.split('|');
        const name = parts[0]?.trim();
        const city = parts[1]?.trim();
        const phone = parts[2]?.trim();

        const AND: any[] = where.AND ?? [];
        if (name) AND.push({ cashCustomerName: name });
        if (city) AND.push({ cashCustomerCity: city });
        if (phone) AND.push({ cashCustomerPhone: phone });
        where.AND = AND;
    } else {
        where.AND = [
            ...(where.AND ?? []),
            {
                OR: [
                    { cashCustomerName: { contains: cashCustomer } },
                    { cashCustomerCity: { contains: cashCustomer } },
                    { cashCustomerPhone: { contains: cashCustomer } },
                ],
            },
        ];
    }
}

// GET sub-categories sold to selected customer (optionally filter by date range)
router.get('/sale-record/sub-categories', async (req: Request, res: Response) => {
    try {
        const customerId = req.query.customerId as string | undefined;
        const customerNameRaw = (req.query.customerName as string | undefined)?.trim();
        const cashCustomer = req.query.cashCustomer as string | undefined;
        const from = req.query.from as string | undefined;
        const to = req.query.to as string | undefined;

        let customerName = customerNameRaw;
        if (!customerName && customerId) {
            const customer = await prisma.customer.findUnique({
                where: { id: customerId },
                select: { name: true },
            });
            if (!customer) {
                return res.status(404).json({ error: 'Customer not found' });
            }
            customerName = customer.name;
        }

        if (!customerName) {
            return res.status(400).json({ error: 'customerName or customerId is required' });
        }

        const saleWhere: any = { customerName };
        applyDateRange(saleWhere, 'saleDate', from, to);
        if (cashCustomer) applyCashCustomerFilter(saleWhere, cashCustomer);

        const soldItems = await prisma.saleItem.findMany({
            where: {
                sale: saleWhere,
                product: { subCategoryId: { not: null } },
            },
            select: {
                product: {
                    select: {
                        subCategory: { select: { id: true, prefix: true } },
                    },
                },
            },
            take: 10000,
        });

        const byId = new Map<string, { id: string; prefix: string | null }>();
        for (const item of soldItems) {
            const subCategory = item.product.subCategory;
            if (!subCategory) continue;
            if (!byId.has(subCategory.id)) {
                byId.set(subCategory.id, { id: subCategory.id, prefix: subCategory.prefix ?? null });
            }
        }

        const subCategories = Array.from(byId.values()).sort((a, b) => (a.prefix ?? '').localeCompare(b.prefix ?? '', undefined, { numeric: true }));

        res.json({
            subCategories,
            customerName,
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET sold sizes for selected sub-category (optionally filter by date range)
router.get('/sale-record/sold-sizes', async (req: Request, res: Response) => {
    try {
        const subCategoryId = req.query.subCategoryId as string | undefined;
        const customerId = req.query.customerId as string | undefined;
        const customerNameRaw = (req.query.customerName as string | undefined)?.trim();
        const cashCustomer = req.query.cashCustomer as string | undefined;
        const from = req.query.from as string | undefined;
        const to = req.query.to as string | undefined;

        if (!subCategoryId) {
            return res.status(400).json({ error: 'subCategoryId is required' });
        }

        let customerName = customerNameRaw;
        if (!customerName && customerId) {
            const customer = await prisma.customer.findUnique({
                where: { id: customerId },
                select: { name: true },
            });
            if (!customer) {
                return res.status(404).json({ error: 'Customer not found' });
            }
            customerName = customer.name;
        }

        const saleWhere: any = {
            product: {
                subCategoryId,
            },
        };
        if (customerName || from || to || cashCustomer) {
            saleWhere.sale = {};
            if (customerName) saleWhere.sale.customerName = customerName;
            applyDateRange(saleWhere.sale, 'saleDate', from, to);
            if (cashCustomer) applyCashCustomerFilter(saleWhere.sale, cashCustomer);
        }

        const soldItems = await prisma.saleItem.findMany({
            where: saleWhere,
            select: {
                product: {
                    select: {
                        sizeValue: true,
                        subCategory: { select: { prefix: true } },
                    },
                },
            },
            take: 10000,
        });

        const seen = new Set<number>();
        const sizes: number[] = [];
        for (const item of soldItems) {
            const size = item.product.sizeValue;
            if (size == null || seen.has(size)) continue;
            seen.add(size);
            sizes.push(size);
        }

        sizes.sort((a, b) => a - b);

        res.json({
            subCategoryId,
            subCategoryPrefix: soldItems[0]?.product.subCategory?.prefix ?? null,
            sizes,
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET sale-record summary for selected customer + sub-category+size + date range
router.get('/sale-record/summary', async (req: Request, res: Response) => {
    try {
        const subCategoryWithSize = req.query.subCategoryWithSize as string | undefined;
        const subCategoryId = req.query.subCategoryId as string | undefined;
        const sizeValueRaw = req.query.sizeValue as string | undefined;
        const customerName = (req.query.customerName as string | undefined)?.trim();
        const cashCustomer = req.query.cashCustomer as string | undefined;
        const from = req.query.from as string | undefined;
        const to = req.query.to as string | undefined;

        let effectiveSubCategoryId = subCategoryId;
        let effectiveSizeValue = sizeValueRaw ? Number(sizeValueRaw) : undefined;

        if (subCategoryWithSize) {
            const parsed = parseSubCategoryWithSizeKey(subCategoryWithSize);
            if (!parsed) {
                return res.status(400).json({ error: 'subCategoryWithSize is invalid (format: subCategoryId|size)' });
            }
            effectiveSubCategoryId = parsed.subCategoryId;
            effectiveSizeValue = parsed.sizeValue;
        }

        const saleDateWhere: any = {};
        if (customerName) saleDateWhere.customerName = customerName;
        applyDateRange(saleDateWhere, 'saleDate', from, to);
        if (cashCustomer) applyCashCustomerFilter(saleDateWhere, cashCustomer);

        const returnDateWhere: any = {};
        if (customerName) returnDateWhere.customerName = customerName;
        applyDateRange(returnDateWhere, 'returnDate', from, to);
        if (cashCustomer) {
            returnDateWhere.sale = returnDateWhere.sale ?? {};
            applyCashCustomerFilter(returnDateWhere.sale, cashCustomer);
        }

        const productWhere: any = {};
        if (effectiveSubCategoryId) productWhere.subCategoryId = effectiveSubCategoryId;
        if (effectiveSizeValue != null && !Number.isNaN(effectiveSizeValue)) productWhere.sizeValue = effectiveSizeValue;

        const [salesAgg, returnsAgg, subCategoryRow] = await Promise.all([
            prisma.saleItem.aggregate({
                where: {
                    ...(Object.keys(productWhere).length > 0 ? { product: productWhere } : {}),
                    sale: saleDateWhere,
                },
                _sum: {
                    quantity: true,
                    subtotal: true,
                },
            }),
            prisma.saleReturnItem.aggregate({
                where: {
                    ...(Object.keys(productWhere).length > 0 ? { product: productWhere } : {}),
                    saleReturn: returnDateWhere,
                },
                _sum: {
                    quantity: true,
                    subtotal: true,
                },
            }),
            effectiveSubCategoryId
                ? prisma.subCategory.findUnique({
                    where: { id: effectiveSubCategoryId },
                    select: { prefix: true },
                })
                : Promise.resolve(null),
        ]);

        const stockOutQty = Number(salesAgg._sum.quantity ?? 0);
        const salesReturnQty = Number(returnsAgg._sum.quantity ?? 0);
        const totalSaleQty = stockOutQty - salesReturnQty;
        const totalSaleAmount = Number(salesAgg._sum.subtotal ?? 0);
        const returnAmount = Number(returnsAgg._sum.subtotal ?? 0);
        const netSaleAmount = totalSaleAmount - returnAmount;

        res.json({
            customerName: customerName || 'All Customers',
            stockOutQty,
            salesReturnQty,
            totalSaleQty,
            totalSaleAmount,
            returnAmount,
            netSaleAmount,
            subCategoryPrefix: subCategoryRow?.prefix ?? null,
            sizeValue: effectiveSizeValue ?? null,
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

function formatCustomerDisplayName(
    customerName: string,
    cashName?: string | null,
    cashCity?: string | null,
    cashPhone?: string | null,
): string {
    const details = [cashName, cashCity, cashPhone]
        .map((str) => str?.trim())
        .filter(Boolean);

    if (details.length > 0) {
        return `${customerName} (${details.join(' · ')})`;
    }
    return customerName;
}

// GET sale-record detail rows for selected customer + sub-category+size + date range
router.get('/sale-record/details', async (req: Request, res: Response) => {
    try {
        const subCategoryWithSize = req.query.subCategoryWithSize as string | undefined;
        const subCategoryId = req.query.subCategoryId as string | undefined;
        const sizeValueRaw = req.query.sizeValue as string | undefined;
        const customerName = (req.query.customerName as string | undefined)?.trim();
        const cashCustomer = req.query.cashCustomer as string | undefined;
        const from = req.query.from as string | undefined;
        const to = req.query.to as string | undefined;
        const search = (req.query.search as string | undefined)?.trim();
        const page = Math.max(1, parseInt(String(req.query.page ?? '1'), 10) || 1);
        const limitRaw = parseInt(String(req.query.limit ?? '20'), 10) || 20;
        if (limitRaw < 1) {
            return res.status(400).json({ error: 'limit must be at least 1' });
        }
        if (limitRaw > 200) {
            return res.status(400).json({ error: 'limit too high. Maximum allowed is 200 rows per request.' });
        }
        const limit = limitRaw;

        let effectiveSubCategoryId = subCategoryId;
        let effectiveSizeValue = sizeValueRaw ? Number(sizeValueRaw) : undefined;

        if (subCategoryWithSize) {
            const parsed = parseSubCategoryWithSizeKey(subCategoryWithSize);
            if (!parsed) {
                return res.status(400).json({ error: 'subCategoryWithSize is invalid (format: subCategoryId|size)' });
            }
            effectiveSubCategoryId = parsed.subCategoryId;
            effectiveSizeValue = parsed.sizeValue;
        }

        const saleDateWhere: any = {};
        if (customerName) saleDateWhere.customerName = customerName;
        applyDateRange(saleDateWhere, 'saleDate', from, to);
        if (cashCustomer) applyCashCustomerFilter(saleDateWhere, cashCustomer);

        const returnDateWhere: any = {};
        if (customerName) returnDateWhere.customerName = customerName;
        applyDateRange(returnDateWhere, 'returnDate', from, to);
        if (cashCustomer) {
            returnDateWhere.sale = returnDateWhere.sale ?? {};
            applyCashCustomerFilter(returnDateWhere.sale, cashCustomer);
        }

        const productWhere: any = {};
        if (effectiveSubCategoryId) productWhere.subCategoryId = effectiveSubCategoryId;
        if (effectiveSizeValue != null && !Number.isNaN(effectiveSizeValue)) productWhere.sizeValue = effectiveSizeValue;

        const [saleItems, returnItems] = await Promise.all([
            prisma.saleItem.findMany({
                where: {
                    ...(Object.keys(productWhere).length > 0 ? { product: productWhere } : {}),
                    sale: saleDateWhere,
                },
                select: {
                    id: true,
                    quantity: true,
                    sale: {
                        select: {
                            id: true,
                            invoiceNumber: true,
                            saleDate: true,
                            customerName: true,
                            cashCustomerName: true,
                            cashCustomerCity: true,
                            cashCustomerPhone: true,
                        },
                    },
                    product: {
                        select: {
                            name: true,
                        },
                    },
                },
            }),
            prisma.saleReturnItem.findMany({
                where: {
                    ...(Object.keys(productWhere).length > 0 ? { product: productWhere } : {}),
                    saleReturn: returnDateWhere,
                },
                select: {
                    id: true,
                    quantity: true,
                    saleReturn: {
                        select: {
                            id: true,
                            returnNumber: true,
                            returnDate: true,
                            customerName: true,
                            sale: {
                                select: {
                                    cashCustomerName: true,
                                    cashCustomerCity: true,
                                    cashCustomerPhone: true,
                                },
                            },
                        },
                    },
                    product: {
                        select: {
                            name: true,
                        },
                    },
                },
            }),
        ]);

        const saleRows = saleItems.map((item) => ({
            id: `sale:${item.id}`,
            product: item.product.name,
            type: 'OUT' as const,
            quantity: Number(item.quantity),
            reference: `sale #${item.sale.invoiceNumber}`,
            date: item.sale.saleDate,
            customerName: formatCustomerDisplayName(
                item.sale.customerName,
                item.sale.cashCustomerName,
                item.sale.cashCustomerCity,
                item.sale.cashCustomerPhone,
            ),
        }));

        const returnRows = returnItems.map((item) => ({
            id: `return:${item.id}`,
            product: item.product.name,
            type: 'IN' as const,
            quantity: Number(item.quantity),
            reference: `return #${item.saleReturn.returnNumber}`,
            date: item.saleReturn.returnDate,
            customerName: formatCustomerDisplayName(
                item.saleReturn.customerName,
                item.saleReturn.sale?.cashCustomerName,
                item.saleReturn.sale?.cashCustomerCity,
                item.saleReturn.sale?.cashCustomerPhone,
            ),
        }));

        const combinedRows = [...saleRows, ...returnRows];
        const filteredRows = !search
            ? combinedRows
            : combinedRows.filter((row) => {
                const searchLower = search.toLowerCase();
                return (
                    row.product.toLowerCase().includes(searchLower) ||
                    row.reference.toLowerCase().includes(searchLower) ||
                    row.customerName.toLowerCase().includes(searchLower) ||
                    row.type.toLowerCase().includes(searchLower) ||
                    String(row.quantity).includes(searchLower)
                );
            });

        const rows = filteredRows.sort(
            (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime(),
        );

        const total = rows.length;
        const totalPages = Math.max(1, Math.ceil(total / limit));
        const pagedRows = rows.slice((page - 1) * limit, page * limit);

        res.json({
            rows: pagedRows,
            total,
            page,
            totalPages,
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET sale-record PDF for selected customer + sub-category+size + date range
router.get('/sale-record/pdf', async (req: Request, res: Response) => {
    try {
        const subCategoryWithSize = req.query.subCategoryWithSize as string | undefined;
        const customerName = (req.query.customerName as string | undefined)?.trim();
        const cashCustomer = req.query.cashCustomer as string | undefined;
        const from = req.query.from as string | undefined;
        const to = req.query.to as string | undefined;
        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
        const colors = getPdfColors(printMode);

        const parsed = parseSubCategoryWithSizeKey(subCategoryWithSize);
        if (!parsed) {
            return res.status(400).json({ error: 'subCategoryWithSize is required (format: subCategoryId|size)' });
        }
        if (!customerName) {
            return res.status(400).json({ error: 'customerName is required' });
        }

        const matchingProducts = await prisma.product.findMany({
            where: {
                subCategoryId: parsed.subCategoryId,
                sizeValue: parsed.sizeValue,
            },
            select: {
                id: true,
                subCategory: { select: { prefix: true } },
            },
        });

        const subCategoryPrefix = matchingProducts[0]?.subCategory?.prefix ?? null;
        const productIds = matchingProducts.map((p) => p.id);

        let stockOutQty = 0;
        let salesReturnQty = 0;
        let totalSaleAmount = 0;
        let returnAmount = 0;

        if (productIds.length > 0) {
            const saleDateWhere: any = { customerName };
            applyDateRange(saleDateWhere, 'saleDate', from, to);
            if (cashCustomer) applyCashCustomerFilter(saleDateWhere, cashCustomer);

            const returnDateWhere: any = { customerName };
            applyDateRange(returnDateWhere, 'returnDate', from, to);
            if (cashCustomer) {
                returnDateWhere.sale = returnDateWhere.sale ?? {};
                applyCashCustomerFilter(returnDateWhere.sale, cashCustomer);
            }

            const [salesAgg, returnsAgg] = await Promise.all([
                prisma.saleItem.aggregate({
                    where: {
                        productId: { in: productIds },
                        sale: saleDateWhere,
                    },
                    _sum: {
                        quantity: true,
                        subtotal: true,
                    },
                }),
                prisma.saleReturnItem.aggregate({
                    where: {
                        productId: { in: productIds },
                        saleReturn: returnDateWhere,
                    },
                    _sum: {
                        quantity: true,
                        subtotal: true,
                    },
                }),
            ]);

            stockOutQty = Number(salesAgg._sum.quantity ?? 0);
            salesReturnQty = Number(returnsAgg._sum.quantity ?? 0);
            totalSaleAmount = Number(salesAgg._sum.subtotal ?? 0);
            returnAmount = Number(returnsAgg._sum.subtotal ?? 0);
        }

        const totalSaleQty = stockOutQty - salesReturnQty;
        const netSaleAmount = totalSaleAmount - returnAmount;

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename=sale-record.pdf');
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, 'Sale Record Report', printMode);
        doc.moveDown(0.8);

        doc.font('Helvetica').fontSize(10).fillColor(colors.muted).text(`Generated: ${new Date().toLocaleString('en-PK')}`);
        doc.moveDown(0.35);

        doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.text).text(`Customer: ${customerName}`);
        doc.moveDown(0.2);
        doc.font('Helvetica').fontSize(10).fillColor(colors.text).text(`Sub Category + Size: ${subCategoryPrefix ?? '-'} ${parsed.sizeValue}`);
        doc.moveDown(0.2);
        doc.font('Helvetica').fontSize(10).fillColor(colors.text).text(`Period: ${from || 'Start'} to ${to || 'Today'}`);
        doc.moveDown(0.8);

        const rows: Array<{ label: string; value: string }> = [
            { label: 'Stock Out Qty (Sale)', value: stockOutQty.toLocaleString('en-PK') },
            { label: 'Sales Return Qty (Stock In)', value: salesReturnQty.toLocaleString('en-PK') },
            { label: 'Total Sale Qty', value: totalSaleQty.toLocaleString('en-PK') },
            {
                label: 'Total Sale Amount',
                value: `Rs. ${totalSaleAmount.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
            },
            {
                label: 'Sales Return Amount',
                value: `Rs. ${returnAmount.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
            },
            {
                label: 'Net Sale Amount',
                value: `Rs. ${netSaleAmount.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
            },
        ];

        const startX = 50;
        const labelX = 62;
        const valueX = 390;
        let y = doc.y;

        doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.primary)
            .text('Metric', labelX, y)
            .text('Value', valueX, y, { width: 155, align: 'right' });
        doc.moveTo(50, y + 14).lineTo(545, y + 14).strokeColor(colors.line).lineWidth(0.9).stroke();
        y += 20;

        rows.forEach((row) => {
            doc.font('Helvetica').fontSize(10).fillColor(colors.text).text(row.label, labelX, y, { width: 310 });
            doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.text).text(row.value, valueX, y, { width: 155, align: 'right' });

            const rowDividerY = y + 14;
            doc.moveTo(50, rowDividerY).lineTo(545, rowDividerY).strokeColor(colors.rowLine).lineWidth(0.7).stroke();
            y += 20;
        });

        drawPdfFooter(doc, printMode);
        doc.end();
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// POST stock in
router.post('/in', async (req: Request, res: Response) => {
    try {
        const { productId, quantity, movementDate, warehouse } = req.body;
        if (!productId || !quantity) {
            return res.status(400).json({ error: 'productId and quantity are required' });
        }
        const date = movementDate ? new Date(movementDate) : undefined;
        const product = await stockIn(productId, quantity, date, warehouse ? String(warehouse) : undefined);
        res.json({ message: 'Stock added successfully', product });
    } catch (error: any) {
        res.status(400).json({ error: safeClientError(error) });
    }
});

// POST stock out (manual)
router.post('/out', async (req: Request, res: Response) => {
    try {
        const { productId, quantity, movementDate, warehouse } = req.body;
        if (!productId || !quantity) {
            return res.status(400).json({ error: 'productId and quantity are required' });
        }
        const date = movementDate ? new Date(movementDate) : undefined;
        const product = await stockOut(productId, quantity, date, warehouse ? String(warehouse) : undefined);
        res.json({ message: 'Stock deducted successfully', product });
    } catch (error: any) {
        res.status(400).json({ error: safeClientError(error) });
    }
});

// PUT update manual stock in/out movement
router.put('/movements/:id', async (req: Request, res: Response) => {
    try {
        const id = String(req.params.id);
        const quantityRaw = Number(req.body?.quantity);
        const movementDateRaw = req.body?.movementDate as string | undefined;
        const warehouseRaw = req.body?.warehouse as string | undefined;

        if (!Number.isFinite(quantityRaw) || !Number.isInteger(quantityRaw) || quantityRaw <= 0) {
            return res.status(400).json({ error: 'quantity must be a positive integer' });
        }

        const movementDate = movementDateRaw ? new Date(movementDateRaw) : undefined;
        if (movementDateRaw && Number.isNaN(movementDate?.getTime())) {
            return res.status(400).json({ error: 'movementDate is invalid' });
        }

        const warehouse = warehouseRaw?.trim();

        const updated = await prisma.$transaction(async (tx) => {
            const movement = await tx.stockMovement.findUnique({ where: { id } });
            if (!movement) throw new Error('Stock movement not found');

            if (movement.movementType !== 'IN' && movement.movementType !== 'OUT') {
                throw new Error('Only stock in/out entries can be edited');
            }

            const baseReference = String(movement.referenceType ?? '').split(':')[0]?.trim();
            if (!baseReference || !['supplier', 'manual'].includes(baseReference)) {
                throw new Error('Only manual stock entries can be edited');
            }

            const product = await tx.product.findUnique({ where: { id: movement.productId } });
            if (!product) throw new Error('Product not found');

            const oldQuantity = movement.quantity;
            const newQuantity = quantityRaw;
            const deltaStock = movement.movementType === 'IN'
                ? (newQuantity - oldQuantity)
                : (oldQuantity - newQuantity);

            const resultingStock = product.currentStock + deltaStock;
            if (resultingStock < 0) {
                throw new Error(`Insufficient stock after edit. Current: ${product.currentStock}, Requested change causes negative stock.`);
            }

            if (movement.movementType === 'OUT' && warehouse) {
                const warehouseStocks = await getProductWarehouseStocks(movement.productId, tx);
                const targetWarehouse = warehouseStocks.find(
                    (w) => w.warehouse.trim().toLowerCase() === warehouse.toLowerCase()
                );
                const oldMovementWh = extractWarehouseFromReferenceType(movement.referenceType);
                const sameWarehouse = oldMovementWh && oldMovementWh.toLowerCase() === warehouse.toLowerCase();
                const availableInWh = (targetWarehouse?.stock ?? 0) + (sameWarehouse ? oldQuantity : 0);
                if (availableInWh < newQuantity) {
                    throw new Error(`Cannot stock out ${newQuantity} units from ${warehouse}. Only ${availableInWh} unit(s) available in this warehouse.`);
                }
            }

            await tx.product.update({
                where: { id: movement.productId },
                data: { currentStock: { increment: deltaStock } },
            });

            const nextReferenceType = warehouse ? `${baseReference}:${warehouse}` : baseReference;

            const saved = await tx.stockMovement.update({
                where: { id },
                data: {
                    quantity: newQuantity,
                    movementDate: movementDate ?? movement.movementDate,
                    referenceType: nextReferenceType,
                },
                include: {
                    product: {
                        select: {
                            id: true,
                            name: true,
                            sizeValue: true,
                            category: { select: { id: true, name: true } },
                            subCategory: { select: { id: true, prefix: true } },
                        },
                    },
                },
            });

            return {
                ...saved,
                warehouse: extractWarehouseFromReferenceType(saved.referenceType),
            };
        });

        res.json({ message: 'Stock movement updated successfully', movement: updated });
    } catch (error: any) {
        if (error.message === 'Stock movement not found') {
            return res.status(404).json({ error: 'Stock movement not found' });
        }
        res.status(400).json({ error: safeClientError(error) });
    }
});

// GET stock movements (ledger) with pagination
router.get('/movements', async (req: Request, res: Response) => {
    try {
        const page = parseInt(req.query.page as string) || 1;
        const limitRaw = parseInt(req.query.limit as string) || 50;
        if (limitRaw < 1) return res.status(400).json({ error: 'limit must be at least 1' });
        if (limitRaw > 200) return res.status(400).json({ error: 'limit too high. Maximum allowed is 200 rows per request.' });
        const limit = limitRaw;
        const where = buildStockMovementWhere(req);
        await appendPurchaseWarehouseSearch(where, req.query.search as string | undefined);

        const [movements, total, grouped] = await Promise.all([
            prisma.stockMovement.findMany({
                where,
                include: {
                    product: {
                        select: {
                            id: true,
                            name: true,
                            sizeValue: true,
                            category: { select: { id: true, name: true } },
                            subCategory: { select: { id: true, prefix: true } },
                        },
                    },
                },
                orderBy: { movementDate: 'asc' },
                skip: (page - 1) * limit,
                take: limit,
            }),
            prisma.stockMovement.count({ where }),
            prisma.stockMovement.groupBy({
                by: ['movementType'],
                where,
                _sum: { quantity: true },
            }),
        ]);

        const purchaseIds = Array.from(new Set(
            movements
                .filter((movement) => movement.referenceType === 'purchase' && Boolean(movement.referenceId))
                .map((movement) => movement.referenceId as string),
        ));

        const purchaseWarehouseMap = new Map<string, string>();
        if (purchaseIds.length > 0) {
            const purchases = await prisma.purchase.findMany({
                where: { id: { in: purchaseIds } },
                select: { id: true, warehouse: true },
            });
            for (const purchase of purchases) {
                purchaseWarehouseMap.set(purchase.id, purchase.warehouse);
            }
        }

        const enrichedMovements = movements.map((movement) => ({
            ...movement,
            warehouse:
                extractWarehouseFromReferenceType(movement.referenceType)
                ?? (movement.referenceType === 'purchase'
                    ? (movement.referenceId ? purchaseWarehouseMap.get(movement.referenceId) ?? null : null)
                    : null),
        }));

        const totalIn = grouped.find((g) => g.movementType === 'IN')?._sum.quantity ?? 0;
        const totalOut = (grouped.find((g) => g.movementType === 'OUT')?._sum.quantity ?? 0)
            + (grouped.find((g) => g.movementType === 'ADJUSTMENT')?._sum.quantity ?? 0);

        res.json({
            movements: enrichedMovements,
            total,
            page,
            totalPages: Math.ceil(total / limit),
            totalIn,
            totalOut,
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET stock movements PDF (filterable)
router.get('/movements/pdf', async (req: Request, res: Response) => {
    try {
        const where = buildStockMovementWhere(req);
        await appendPurchaseWarehouseSearch(where, req.query.search as string | undefined);
        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
        const colors = getPdfColors(printMode);

        const [movements, grouped] = await Promise.all([
            prisma.stockMovement.findMany({
                where,
                include: {
                    product: {
                        select: {
                            id: true,
                            name: true,
                        },
                    },
                },
                orderBy: { movementDate: 'asc' },
                take: 2000,
            }),
            prisma.stockMovement.groupBy({
                by: ['movementType'],
                where,
                _sum: { quantity: true },
            }),
        ]);

        const totalIn = Number(grouped.find((g) => g.movementType === 'IN')?._sum.quantity ?? 0);
        const totalOut = Number(
            (grouped.find((g) => g.movementType === 'OUT')?._sum.quantity ?? 0)
            + (grouped.find((g) => g.movementType === 'ADJUSTMENT')?._sum.quantity ?? 0),
        );

        const parseProductSortParts = (name: string) => {
            const normalized = name.trim();
            const match = normalized.match(/^(.*?)(?:\s+(\d+(?:\.\d+)?))?$/);
            const base = (match?.[1] ?? normalized).trim();
            const sizeRaw = match?.[2];
            const sizeParsed = sizeRaw != null ? Number(sizeRaw) : Number.POSITIVE_INFINITY;

            return {
                base,
                size: Number.isFinite(sizeParsed) ? sizeParsed : Number.POSITIVE_INFINITY,
                normalized,
            };
        };

        const compareProductNamesAscending = (a: string, b: string) => {
            const aParts = parseProductSortParts(a);
            const bParts = parseProductSortParts(b);

            const baseCompare = aParts.base.localeCompare(bParts.base, undefined, {
                numeric: true,
                sensitivity: 'base',
            });
            if (baseCompare !== 0) return baseCompare;

            if (aParts.size !== bParts.size) return aParts.size - bParts.size;

            return aParts.normalized.localeCompare(bParts.normalized, undefined, {
                numeric: true,
                sensitivity: 'base',
            });
        };

        const purchaseIds = Array.from(new Set(
            movements
                .filter((movement) => movement.referenceType === 'purchase' && Boolean(movement.referenceId))
                .map((movement) => movement.referenceId as string),
        ));

        const purchaseWarehouseMap = new Map<string, string>();
        if (purchaseIds.length > 0) {
            const purchases = await prisma.purchase.findMany({
                where: { id: { in: purchaseIds } },
                select: { id: true, warehouse: true },
            });
            for (const purchase of purchases) {
                purchaseWarehouseMap.set(purchase.id, purchase.warehouse);
            }
        }

        const enrichedMovements = movements.map((movement) => ({
            ...movement,
            warehouse:
                extractWarehouseFromReferenceType(movement.referenceType)
                ?? (movement.referenceType === 'purchase'
                    ? (movement.referenceId ? purchaseWarehouseMap.get(movement.referenceId) ?? null : null)
                    : null),
        }));

        const sortedMovements = [...enrichedMovements].sort((a, b) => {
            const productCompare = compareProductNamesAscending(a.product.name, b.product.name);
            if (productCompare !== 0) return productCompare;
            return new Date(a.movementDate).getTime() - new Date(b.movementDate).getTime();
        });

        const headingColor = theme === 'WAJID' ? (printMode === 'bw' ? '#000000' : '#0f766e') : colors.primary;

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename=stock-movements.pdf');
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, 'Stock Movements Report', printMode);
        doc.moveDown(0.8);

        doc.fontSize(10).fillColor(colors.muted).text(`Generated: ${new Date().toLocaleString('en-PK')}`);
        doc.moveDown(0.35);
        doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.text).text(`Total Stock In: +${totalIn.toLocaleString('en-PK')}`);
        doc.moveDown(0.2);
        doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.text).text(`Total Stock Out: -${totalOut.toLocaleString('en-PK')}`);
        doc.moveDown(0.6);

        const tableTop = doc.y;
        const xProduct = 50;
        const xType = 206;
        const xQty = 260;
        const xWarehouse = 314;
        const xDate = 476;
        const pageBottomY = doc.page.height - doc.page.margins.bottom - 18;

        const drawTableHeader = (headerY: number) => {
            doc.font('Helvetica-Bold').fontSize(10).fillColor(headingColor)
                .text('Product', xProduct, headerY)
                .text('Type', xType, headerY)
                .text('Qty', xQty, headerY)
            .text('Warehouse', xWarehouse, headerY)
                .text('Date', xDate, headerY);

            doc.moveTo(50, headerY + 15).lineTo(545, headerY + 15).strokeColor(colors.line).lineWidth(0.9).stroke();
        };

        drawTableHeader(tableTop);

        let y = tableTop + 22;

        for (const movement of sortedMovements) {
            const productLabel = movement.product.name;
            const lineHeight = 14;

            if (y + lineHeight + 8 > pageBottomY) {
                doc.addPage();
                const nextTableTop = 50;
                drawTableHeader(nextTableTop);
                y = nextTableTop + 22;
            }

            const typeLabel = movement.movementType;
            const qtyLabel = `${movement.movementType === 'IN' ? '+' : '-'}${movement.quantity}`;
            const warehouseLabel = movement.warehouse ?? '—';
            const dateLabel = new Date(movement.movementDate).toLocaleDateString('en-PK');

            doc.font('Helvetica').fontSize(9).fillColor(colors.text)
                .text(productLabel, xProduct, y, { width: 150, ellipsis: true, lineBreak: false })
                .text(typeLabel, xType, y, { width: 50, lineBreak: false })
                .text(qtyLabel, xQty, y, { width: 50, lineBreak: false })
                .text(warehouseLabel, xWarehouse, y, { width: 90, ellipsis: true, lineBreak: false })
                .text(dateLabel, xDate, y, { width: 66, lineBreak: false });

            y += lineHeight + 8;
            doc.moveTo(50, y - 4).lineTo(545, y - 4).strokeColor(colors.rowLine).lineWidth(0.7).stroke();
        }

        doc.end();
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// PUT update a stock movement + recalculate product currentStock
router.put('/movements/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const { quantity, movementType, movementDate } = req.body;

        if (!quantity || quantity <= 0) {
            return res.status(400).json({ error: 'quantity must be greater than 0' });
        }
        if (!['IN', 'OUT', 'ADJUSTMENT'].includes(movementType)) {
            return res.status(400).json({ error: 'movementType must be IN, OUT, or ADJUSTMENT' });
        }

        const movement = await prisma.stockMovement.findUnique({ where: { id } });
        if (!movement) return res.status(404).json({ error: 'Movement not found' });

        // Update the movement record
        await prisma.stockMovement.update({
            where: { id },
            data: {
                quantity: Number(quantity),
                movementType,
                movementDate: movementDate ? new Date(movementDate) : movement.movementDate,
            },
        });

        // Recalculate product currentStock from all movements
        const grouped = await prisma.stockMovement.groupBy({
            by: ['movementType'],
            where: { productId: movement.productId },
            _sum: { quantity: true },
        });
        const totalIn = grouped.find((g) => g.movementType === 'IN')?._sum.quantity ?? 0;
        const totalOut = (grouped.find((g) => g.movementType === 'OUT')?._sum.quantity ?? 0)
            + (grouped.find((g) => g.movementType === 'ADJUSTMENT')?._sum.quantity ?? 0);
        const newStock = Math.max(0, Number(totalIn) - Number(totalOut));

        await prisma.product.update({
            where: { id: movement.productId },
            data: { currentStock: newStock },
        });

        res.json({ message: 'Movement updated', currentStock: newStock });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

export default router;
