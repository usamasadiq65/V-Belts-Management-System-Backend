import { safeClientError } from '../lib/safeClientError';
import { Router, Request, Response } from 'express';
import PDFDocument from 'pdfkit';
import prisma from '../lib/db';
import { createSingleProduct, createRangeProducts, createTimingProduct } from '../lib/product-generator';
import { calculateStockStatus } from '../lib/status';
import { drawPdfFooter, drawPdfLetterhead, resolvePdfTheme, getPdfColors } from '../lib/pdf-branding';
import { getProductWarehouseStocks, extractWarehouseFromReferenceType } from '../lib/transactions';

const router = Router();

function parseProductNameForSortFields(name: string) {
    const trimmed = name.trim();
    const match = trimmed.match(/^(.*?)(?:\s+(\d+))?$/);
    const basePart = (match?.[1] ?? trimmed).trim();
    const sizePart = match?.[2] ? Number(match[2]) : NaN;

    return {
        baseName: basePart || trimmed,
        sizeValue: Number.isFinite(sizePart) ? sizePart : null,
    };
}

// GET all products with pagination
router.get('/', async (req: Request, res: Response) => {
    try {
        const page = parseInt(req.query.page as string) || 1;
        const limitRaw = parseInt(req.query.limit as string) || 20;
        if (limitRaw < 1) return res.status(400).json({ error: 'limit must be at least 1' });
        if (limitRaw > 5000) return res.status(400).json({ error: 'limit too high. Maximum allowed is 5000 rows per request.' });
        const limit = limitRaw;
        const categoryId = req.query.categoryId as string;
        const subCategoryId = req.query.subCategoryId as string;
        const search = req.query.search as string;
        const sizeFromRaw = req.query.sizeFrom as string | undefined;
        const sizeToRaw = req.query.sizeTo as string | undefined;

        const where: any = { isActive: true };
        if (categoryId) where.categoryId = categoryId;
        if (subCategoryId) where.subCategoryId = subCategoryId;
        if (search?.trim()) {
            const terms = search.trim().split(/\s+/).filter(Boolean);
            where.AND = terms.map((term) => ({
                OR: [
                    { name: { contains: term } },
                    {
                        purchaseItems: {
                            some: {
                                purchase: {
                                    warehouse: { contains: term },
                                },
                            },
                        },
                    },
                ],
            }));
        }
        const sizeFrom = sizeFromRaw !== undefined ? Number(sizeFromRaw) : undefined;
        const sizeTo = sizeToRaw !== undefined ? Number(sizeToRaw) : undefined;
        const hasSizeFrom = Number.isFinite(sizeFrom);
        const hasSizeTo = Number.isFinite(sizeTo);
        if (hasSizeFrom || hasSizeTo) {
            where.sizeValue = {};
            if (hasSizeFrom) where.sizeValue.gte = sizeFrom;
            if (hasSizeTo) where.sizeValue.lte = sizeTo;
        }

        const [products, total] = await Promise.all([
            prisma.product.findMany({
                where,
                include: {
                    category: { select: { name: true, formula: true } },
                    subCategory: { select: { prefix: true, brandGroup: true } },
                },
                orderBy: [
                    { category: { name: 'asc' } },
                    { subCategory: { prefix: 'asc' } },
                    { baseName: 'asc' },
                    { sizeValue: 'asc' },
                    { name: 'asc' },
                ],
                skip: (page - 1) * limit,
                take: limit,
            }),
            prisma.product.count({ where }),
        ]);

        const productIds = products.map((product) => product.id);
        const warehouseByProduct = new Map<string, string>();

        if (productIds.length > 0) {
            // 1. Fetch all stock movements for these products
            const movements = await prisma.stockMovement.findMany({
                where: { productId: { in: productIds } },
                select: {
                    productId: true,
                    quantity: true,
                    movementType: true,
                    referenceType: true,
                    referenceId: true,
                }
            });

            // 2. Fetch associated purchases for the movements that are purchases
            const purchaseIds = Array.from(new Set(
                movements
                    .filter(m => m.referenceType === 'purchase' && Boolean(m.referenceId))
                    .map(m => m.referenceId as string)
            ));

            const purchaseWarehouseMap = new Map<string, string>();
            if (purchaseIds.length > 0) {
                const purchases = await prisma.purchase.findMany({
                    where: { id: { in: purchaseIds } },
                    select: { id: true, warehouse: true }
                });
                for (const p of purchases) {
                    purchaseWarehouseMap.set(p.id, p.warehouse);
                }
            }

            // Fetch the default/oldest warehouse name dynamically for fallback (preferring 2ND FLOOR if exists)
            const has2ndFloor = await prisma.warehouse.findFirst({ where: { name: '2ND FLOOR' } });
            const defaultWarehouseName = has2ndFloor ? '2ND FLOOR' : (await prisma.warehouse.findFirst({ orderBy: { createdAt: 'asc' } }))?.name || '2ND FLOOR';

            // 3. Compute net stock by product and warehouse
            const productWarehouseStock = new Map<string, Map<string, number>>();

            for (const m of movements) {
                let warehouse = extractWarehouseFromReferenceType(m.referenceType)
                    || (m.referenceType === 'purchase' && m.referenceId ? purchaseWarehouseMap.get(m.referenceId) : null);
                
                if (!warehouse) {
                    warehouse = defaultWarehouseName;
                }

                const qty = m.quantity;
                const change = (m.movementType === 'IN') ? qty : -qty;

                if (!productWarehouseStock.has(m.productId)) {
                    productWarehouseStock.set(m.productId, new Map<string, number>());
                }
                const warehouseMap = productWarehouseStock.get(m.productId)!;
                warehouseMap.set(warehouse, (warehouseMap.get(warehouse) ?? 0) + change);
            }

            // 4. Populate maps
            var productWarehouses = new Map<string, { warehouse: string, stock: number }[]>();
            for (const product of products) {
                const warehouseMap = productWarehouseStock.get(product.id);
                if (warehouseMap) {
                    // Separate into positive and negative stocks
                    let negativeTotal = 0;
                    const positiveWarehouses: { name: string; stock: number }[] = [];
                    
                    for (const [name, stock] of warehouseMap.entries()) {
                        if (stock < 0) {
                            negativeTotal += Math.abs(stock);
                        } else if (stock > 0) {
                            positiveWarehouses.push({ name, stock });
                        }
                    }

                    // Sort positive warehouses by stock descending
                    positiveWarehouses.sort((a, b) => b.stock - a.stock);

                    // Deduct negativeTotal from positive warehouses
                    for (const w of positiveWarehouses) {
                        if (negativeTotal <= 0) break;
                        const deduction = Math.min(w.stock, negativeTotal);
                        w.stock -= deduction;
                        negativeTotal -= deduction;
                    }

                    const activeWarehouses = positiveWarehouses
                        .map(w => {
                            const cappedStock = Math.max(0, Math.min(w.stock, Number(product.currentStock)));
                            return { warehouse: w.name, stock: cappedStock };
                        })
                        .filter(w => w.stock > 0);

                    if (activeWarehouses.length > 0) {
                        warehouseByProduct.set(product.id, activeWarehouses.map(w => w.warehouse).join(', '));
                        productWarehouses.set(product.id, activeWarehouses);
                    }
                }
            }
        }

        // Add dynamic stock status
        const enriched = products.map((p) => ({
            ...p,
            warehouse: warehouseByProduct.get(p.id) ?? null,
            warehouses: productWarehouses.get(p.id) ?? [],
            stockStatus: calculateStockStatus(
                p.currentStock,
                p.lowThreshold,
                p.mediumThreshold,
                p.highThreshold
            ),
        }));

        res.json({
            products: enriched,
            total,
            page,
            totalPages: Math.ceil(total / limit),
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET remaining stock summary (aggregate sum)
router.get('/remaining-summary', async (req: Request, res: Response) => {
    try {
        const categoryId = req.query.categoryId as string;
        const subCategoryId = req.query.subCategoryId as string;
        const subCategoryWithSize = req.query.subCategoryWithSize as string;
        const search = req.query.search as string;

        const where: any = { isActive: true };
        if (categoryId) where.categoryId = categoryId;

        let effectiveSubCategoryId = subCategoryId;
        let effectiveSizeValue: number | undefined;

        if (subCategoryWithSize) {
            const [scId, size] = subCategoryWithSize.split('|');
            if (scId) effectiveSubCategoryId = scId;
            if (size && !Number.isNaN(Number(size))) effectiveSizeValue = Number(size);
        }

        if (effectiveSubCategoryId) where.subCategoryId = effectiveSubCategoryId;
        if (effectiveSizeValue != null && !Number.isNaN(effectiveSizeValue)) where.sizeValue = effectiveSizeValue;

        if (search?.trim()) {
            const terms = search.trim().split(/\s+/).filter(Boolean);
            where.AND = terms.map((term) => ({
                OR: [
                    { name: { contains: term } },
                    {
                        purchaseItems: {
                            some: {
                                purchase: {
                                    warehouse: { contains: term },
                                },
                            },
                        },
                    },
                ],
            }));
        }

        const [aggregate, matchedProducts] = await Promise.all([
            prisma.product.aggregate({
                where,
                _sum: {
                    currentStock: true,
                },
            }),
            prisma.product.findMany({
                where,
                select: {
                    name: true,
                },
                take: 2,
            }),
        ]);

        const totalRemaining = Number(aggregate._sum.currentStock ?? 0);
        const singleName = matchedProducts.length === 1 ? matchedProducts[0].name : null;

        res.json({
            totalRemaining,
            singleName,
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET unique subcategories + sizes combinations
router.get('/sub-categories-sizes', async (req: Request, res: Response) => {
    try {
        const categoryId = req.query.categoryId as string;
        const subCategoryId = req.query.subCategoryId as string;

        const where: any = {
            isActive: true,
            subCategoryId: { not: null },
            sizeValue: { not: null },
        };
        if (categoryId) where.categoryId = categoryId;
        if (subCategoryId) where.subCategoryId = subCategoryId;

        const products = await prisma.product.findMany({
            where,
            select: {
                subCategoryId: true,
                sizeValue: true,
                subCategory: {
                    select: {
                        prefix: true,
                    },
                },
            },
            distinct: ['subCategoryId', 'sizeValue'],
        });

        const options = products.map((p) => ({
            subCategoryId: p.subCategoryId,
            sizeValue: p.sizeValue,
            prefix: p.subCategory?.prefix ?? 'N/A',
        }));

        res.json(options);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET products PDF export (filterable)
router.get('/pdf/export', async (req: Request, res: Response) => {
    try {
        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
        const colors = getPdfColors(printMode);
        const search = (req.query.search as string | undefined)?.trim();
        const categoryId = req.query.categoryId as string | undefined;
        const subCategoryId = req.query.subCategoryId as string | undefined;
        const subCategoryPrefix = req.query.subCategoryPrefix as string | undefined;
        const thresholdLevel = (req.query.thresholdLevel as string | undefined)?.toUpperCase();
        const from = (req.query.from as string | undefined)?.trim();
        const to = (req.query.to as string | undefined)?.trim();
        const sizeFromRaw = req.query.sizeFrom as string | undefined;
        const sizeToRaw = req.query.sizeTo as string | undefined;
        const title = (req.query.title as string | undefined)?.trim() || 'Products Report';
        const subtitle = (req.query.subtitle as string | undefined)?.trim();

        const where: any = { isActive: true };
        if (search) {
            const terms = search.split(/\s+/).filter(Boolean);
            where.AND = terms.map((term) => ({
                OR: [
                    { name: { contains: term } },
                    {
                        purchaseItems: {
                            some: {
                                purchase: {
                                    warehouse: { contains: term },
                                },
                            },
                        },
                    },
                ],
            }));
        }
        if (categoryId) where.categoryId = categoryId;
        if (subCategoryId) where.subCategoryId = subCategoryId;
        if (subCategoryPrefix) where.subCategory = { is: { prefix: subCategoryPrefix } };
        if (from || to) {
            const createdAt: { gte?: Date; lt?: Date } = {};
            if (from) {
                createdAt.gte = new Date(from);
            }
            if (to) {
                const toDateExclusive = new Date(to);
                toDateExclusive.setDate(toDateExclusive.getDate() + 1);
                createdAt.lt = toDateExclusive;
            }
            where.createdAt = createdAt;
        }

        const products = await prisma.product.findMany({
            where,
            include: {
                category: { select: { name: true, formula: true } },
                subCategory: { select: { prefix: true, brandGroup: true } },
            },
            orderBy: { name: 'asc' },
            take: 10000,
        });

        let rows = products.map((product) => ({
            ...product,
            stockStatus: calculateStockStatus(
                product.currentStock,
                product.lowThreshold,
                product.mediumThreshold,
                product.highThreshold,
            ),
        }));

        const sizeFrom = sizeFromRaw != null && sizeFromRaw !== '' ? Number(sizeFromRaw) : undefined;
        const sizeTo = sizeToRaw != null && sizeToRaw !== '' ? Number(sizeToRaw) : undefined;
        if (sizeFrom != null && sizeTo != null && Number.isFinite(sizeFrom) && Number.isFinite(sizeTo)) {
            const min = Math.min(sizeFrom, sizeTo);
            const max = Math.max(sizeFrom, sizeTo);
            rows = rows.filter((product) => product.sizeValue != null && product.sizeValue >= min && product.sizeValue <= max);
        }

        if (thresholdLevel === 'LOW' || thresholdLevel === 'MEDIUM' || thresholdLevel === 'HIGH') {
            rows = rows.filter((product) => product.stockStatus === thresholdLevel);
        }

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename=products-report.pdf');
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, title, printMode);
        doc.moveDown(0.6);
        if (subtitle) {
            doc.font('Helvetica').fontSize(10).fillColor(colors.text).text(subtitle);
            doc.moveDown(0.3);
        }
        doc.font('Helvetica').fontSize(10).fillColor(colors.muted).text(`Generated: ${new Date().toLocaleString('en-PK')}`);
        doc.font('Helvetica').fontSize(10).fillColor(colors.muted).text(`Total items: ${rows.length}`);
        doc.moveDown(0.6);

        const xProduct = 50;
        const xCategory = 190;
        const xSub = 275;
        const xPrice = 350;
        const xStock = 410;
        const xStatus = 475;
        const pageBottomYWithFooter = doc.page.height - doc.page.margins.bottom - 52;
        const pageBottomYNoFooter = doc.page.height - doc.page.margins.bottom - 18;

        const drawTableHeader = (headerY: number) => {
            doc.font('Helvetica-Bold').fontSize(9).fillColor(colors.primary)
                .text('Product', xProduct, headerY)
                .text('Category', xCategory, headerY)
                .text('Sub Cat', xSub, headerY)
                .text('Price', xPrice, headerY)
                .text('Stock', xStock, headerY)
                .text('Status', xStatus, headerY);
            doc.moveTo(50, headerY + 14).lineTo(545, headerY + 14).strokeColor(colors.line).lineWidth(0.9).stroke();
        };

        let tableTop = doc.y;
        drawTableHeader(tableTop);
        let y = tableTop + 20;

        for (let index = 0; index < rows.length; index++) {
            const row = rows[index];
            const isLastRow = index === rows.length - 1;
            const activePageBottomY = isLastRow ? pageBottomYWithFooter : pageBottomYNoFooter;
            const productLabel = row.name;
            const lineHeight = Math.max(doc.heightOfString(productLabel, { width: 130 }), 13);

            if (y + lineHeight + 8 > activePageBottomY) {
                doc.addPage();
                tableTop = 50;
                drawTableHeader(tableTop);
                y = tableTop + 20;
            }

            doc.font('Helvetica').fontSize(8.5).fillColor(colors.text)
                .text(productLabel, xProduct, y, { width: 130 })
                .text(row.category?.name ?? '-', xCategory, y, { width: 80 })
                .text(row.subCategory?.prefix ?? '-', xSub, y, { width: 70 })
                .text(`Rs. ${Number(row.price).toFixed(2)}`, xPrice, y, { width: 55 })
                .text(String(row.currentStock), xStock, y, { width: 55 })
                .text(row.stockStatus, xStatus, y, { width: 65 });

            y += lineHeight + 8;
            doc.moveTo(50, y - 4).lineTo(545, y - 4).strokeColor(colors.rowLine).lineWidth(0.7).stroke();
        }

        drawPdfFooter(doc, printMode);
        doc.end();
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET warehouses with stock for a single product or multiple products (comma-separated)
router.get('/:id/warehouses', async (req: Request, res: Response) => {
    try {
        const idParam = req.params.id as string;
        const ids = idParam.split(',').map(s => s.trim()).filter(Boolean);

        if (ids.length === 0) {
            return res.json({ warehouses: [] });
        }

        if (ids.length === 1) {
            const warehouses = await getProductWarehouseStocks(ids[0]);
            return res.json({ warehouses });
        }

        const warehouseMap = new Map<string, number>();
        for (const id of ids) {
            const whList = await getProductWarehouseStocks(id);
            for (const wh of whList) {
                warehouseMap.set(wh.warehouse, (warehouseMap.get(wh.warehouse) || 0) + wh.stock);
            }
        }

        const result = Array.from(warehouseMap.entries())
            .map(([warehouse, stock]) => ({ warehouse, stock }))
            .filter(w => w.stock > 0);

        res.json({ warehouses: result });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET single product
router.get('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const product = await prisma.product.findUnique({
            where: { id },
            include: {
                category: { select: { id: true, name: true, formula: true } },
            },
        });
        if (!product) return res.status(404).json({ error: 'Product not found' });

        const warehouses = await getProductWarehouseStocks(id);

        res.json({
            ...product,
            warehouses,
            stockStatus: calculateStockStatus(
                product.currentStock,
                product.lowThreshold,
                product.mediumThreshold,
                product.highThreshold
            ),
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// POST create timing product (string-named, no prefix/size integer)
router.post('/timing', async (req: Request, res: Response) => {
    try {
        const product = await createTimingProduct(req.body);
        res.status(201).json(product);
    } catch (error: any) {
        res.status(400).json({ error: safeClientError(error) });
    }
});

// POST create single product
router.post('/single', async (req: Request, res: Response) => {
    try {
        const product = await createSingleProduct(req.body);
        res.status(201).json(product);
    } catch (error: any) {
        res.status(400).json({ error: safeClientError(error) });
    }
});

// POST create range products
router.post('/range', async (req: Request, res: Response) => {
    try {
        const products = await createRangeProducts(req.body);
        res.status(201).json({ created: products.length, products });
    } catch (error: any) {
        res.status(400).json({ error: safeClientError(error) });
    }
});

// PUT update product (name, price, thresholds, is_active)
router.put('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const { name, price, lowThreshold, mediumThreshold, highThreshold, isActive } = req.body;

        // If renaming, check for duplicate
        if (name !== undefined) {
            const duplicate = await prisma.product.findFirst({ where: { name, NOT: { id } } });
            if (duplicate) return res.status(400).json({ error: `Product name "${name}" already exists.` });
        }

        const parsedName = name !== undefined ? parseProductNameForSortFields(String(name)) : null;

        const product = await prisma.product.update({
            where: { id },
            data: {
                ...(name !== undefined && { name }),
            ...(parsedName && { baseName: parsedName.baseName, sizeValue: parsedName.sizeValue }),
                ...(price !== undefined && { price }),
                ...(lowThreshold !== undefined && { lowThreshold }),
                ...(mediumThreshold !== undefined && { mediumThreshold }),
                ...(highThreshold !== undefined && { highThreshold }),
                ...(isActive !== undefined && { isActive }),
            },
        });
        res.json(product);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// DELETE product (hard delete only when safe)
router.delete('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;

        const existing = await prisma.product.findUnique({ where: { id } });
        if (!existing) {
            res.status(404).json({ error: 'Product not found' });
            return;
        }
        if (existing.currentStock > 0) {
            res.status(400).json({ error: 'Cannot delete a product with stock greater than 0. Please reduce stock first.' });
            return;
        }

        const [stockMovementCount, saleItemCount, saleReturnItemCount] = await Promise.all([
            prisma.stockMovement.count({ where: { productId: id } }),
            prisma.saleItem.count({ where: { productId: id } }),
            prisma.saleReturnItem.count({ where: { productId: id } }),
        ]);

        if (stockMovementCount > 0 || saleItemCount > 0 || saleReturnItemCount > 0) {
            const details = [];
            if (stockMovementCount > 0) details.push(`${stockMovementCount} stock movement(s)`);
            if (saleItemCount > 0) details.push(`${saleItemCount} sale item(s)`);
            if (saleReturnItemCount > 0) details.push(`${saleReturnItemCount} sale return item(s)`);
            res.status(400).json({
                error: `Cannot delete this product because it is linked to existing records: ${details.join(', ')}. Consider archiving the product instead.`,
            });
            return;
        }

        // Safe to delete
        await prisma.product.delete({ where: { id } });
        res.json({ message: 'Product deleted' });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

export default router;
