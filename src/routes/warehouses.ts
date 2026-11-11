import { safeClientError } from '../lib/safeClientError';
import { Router, Request, Response } from 'express';
import PDFDocument from 'pdfkit';
import prisma from '../lib/db';
import { drawPdfFooter, drawPdfLetterhead, resolvePdfTheme, getPdfColors } from '../lib/pdf-branding';
import { getProductWarehouseStocks, getAllProductsWarehouseStocksBatch } from '../lib/transactions';

const router = Router();

router.get('/', async (req: Request, res: Response) => {
    try {
        const page = parseInt(req.query.page as string) || 1;
        const limitRaw = parseInt(req.query.limit as string) || 20;
        if (limitRaw < 1) return res.status(400).json({ error: 'limit must be at least 1' });
        if (limitRaw > 5000) return res.status(400).json({ error: 'limit too high. Maximum allowed is 5000 rows per request.' });
        const limit = limitRaw;
        const search = (req.query.search as string | undefined)?.trim();

        const where: any = {};
        if (search) {
            where.name = { contains: search };
        }

        const [warehouses, total] = await Promise.all([
            prisma.warehouse.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                skip: (page - 1) * limit,
                take: limit,
            }),
            prisma.warehouse.count({ where }),
        ]);

        res.json({ warehouses, total, page, totalPages: Math.ceil(total / limit) });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

router.post('/transfer', async (req: Request, res: Response) => {
    try {
        const { productId, fromWarehouse, toWarehouse, quantity } = req.body;

        if (!productId) return res.status(400).json({ error: 'productId is required' });
        if (!fromWarehouse || !String(fromWarehouse).trim()) return res.status(400).json({ error: 'fromWarehouse is required' });
        if (!toWarehouse || !String(toWarehouse).trim()) return res.status(400).json({ error: 'toWarehouse is required' });

        const qty = Number(quantity);
        if (!Number.isInteger(qty) || qty <= 0) {
            return res.status(400).json({ error: 'quantity must be a positive integer' });
        }

        const src = String(fromWarehouse).trim();
        const dest = String(toWarehouse).trim();
        if (src.toLowerCase() === dest.toLowerCase()) {
            return res.status(400).json({ error: 'Source and destination warehouses must be different' });
        }

        const product = await prisma.product.findUnique({ where: { id: productId } });
        if (!product) return res.status(404).json({ error: 'Product not found' });
        if (!product.isActive) return res.status(400).json({ error: 'Product is inactive' });

        // Check source warehouse available stock
        const warehouseStocks = await getProductWarehouseStocks(productId);
        const sourceWh = warehouseStocks.find(w => w.warehouse.trim().toLowerCase() === src.toLowerCase());
        const availableInSource = sourceWh?.stock ?? 0;

        if (availableInSource < qty) {
            return res.status(400).json({
                error: `Insufficient stock in ${src} for ${product.name}. Available: ${availableInSource}, Requested: ${qty}`
            });
        }

        const transferId = `transfer-${Date.now()}`;
        const effectiveDate = new Date();

        await prisma.$transaction([
            prisma.stockMovement.create({
                data: {
                    productId,
                    movementType: 'OUT',
                    quantity: qty,
                    referenceType: `transfer_out:${src}`,
                    referenceId: transferId,
                    movementDate: effectiveDate,
                },
            }),
            prisma.stockMovement.create({
                data: {
                    productId,
                    movementType: 'IN',
                    quantity: qty,
                    referenceType: `transfer_in:${dest}`,
                    referenceId: transferId,
                    movementDate: effectiveDate,
                },
            }),
        ]);

        res.json({
            success: true,
            message: `Successfully transferred ${qty} unit(s) of ${product.name} from ${src} to ${dest}`,
            transferredQty: qty,
            productName: product.name,
            fromWarehouse: src,
            toWarehouse: dest,
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

router.get('/pdf/export', async (req: Request, res: Response) => {
    try {
        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
        const colors = getPdfColors(printMode);
        const search = (req.query.search as string | undefined)?.trim();

        const where: any = {};
        if (search) {
            where.name = { contains: search };
        }

        const warehouses = await prisma.warehouse.findMany({
            where,
            orderBy: [{ name: 'asc' }, { createdAt: 'asc' }],
            take: 5000,
            select: {
                name: true,
            },
        });

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'attachment; filename=warehouses-report.pdf');
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, 'Warehouses Report', printMode);
        doc.moveDown(0.6);
        doc.font('Helvetica').fontSize(10).fillColor(colors.muted).text(`Generated: ${new Date().toLocaleString('en-PK')}`);
        if (search) {
            doc.moveDown(0.15);
            doc.font('Helvetica').fontSize(10).fillColor(colors.muted).text(`Search: ${search}`);
        }
        doc.moveDown(0.15);
        doc.font('Helvetica').fontSize(10).fillColor(colors.muted).text(`Total warehouses: ${warehouses.length}`);
        doc.moveDown(0.6);

        const xName = 50;
        const pageBottomY = doc.page.height - doc.page.margins.bottom - 60;

        const drawHeader = (y: number) => {
            doc.font('Helvetica-Bold').fontSize(9).fillColor(colors.primary)
                .text('Name', xName, y);
            doc.moveTo(50, y + 14).lineTo(550, y + 14).strokeColor(colors.line).lineWidth(0.9).stroke();
        };

        let y = doc.y;
        drawHeader(y);
        y += 20;

        warehouses.forEach((warehouse) => {
            const lineHeight = Math.max(
                doc.heightOfString(warehouse.name || '-', { width: 110 }),
                13,
            );

            if (y + lineHeight + 8 > pageBottomY) {
                doc.addPage({ size: 'A4', margin: 50 });
                y = 50;
                drawHeader(y);
                y += 20;
            }

            doc.font('Helvetica').fontSize(8.4).fillColor(colors.text)
                .text(warehouse.name || '-', xName, y, { width: 490, ellipsis: true });

            y += lineHeight + 8;
            doc.moveTo(50, y - 4).lineTo(550, y - 4).strokeColor(colors.rowLine).lineWidth(0.7).stroke();
        });

        drawPdfFooter(doc, printMode);
        doc.end();
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

router.get('/:id/stock', async (req: Request, res: Response) => {
    try {
        const identifier = req.params.id;
        const page = Math.max(1, parseInt(req.query.page as string) || 1);
        const limitRaw = parseInt(req.query.limit as string) || 20;
        const limit = Math.min(200, Math.max(1, limitRaw));
        const search = (req.query.search as string | undefined)?.trim().toLowerCase();

        const warehouse = await prisma.warehouse.findFirst({
            where: {
                OR: [
                    { id: identifier },
                    { name: identifier },
                ],
            },
        });
        if (!warehouse) return res.status(404).json({ error: 'Warehouse not found' });

        const [products, allStocksMap] = await Promise.all([
            prisma.product.findMany({
                where: { isActive: true },
                include: {
                    category: { select: { name: true, formula: true } },
                    subCategory: { select: { prefix: true, brandGroup: true } },
                },
                orderBy: [{ name: 'asc' }],
            }),
            getAllProductsWarehouseStocksBatch(),
        ]);

        const warehouseProducts: any[] = [];
        let totalWarehouseStock = 0;
        const targetWhNameLower = warehouse.name.trim().toLowerCase();

        for (const prod of products) {
            const whStocks = allStocksMap.get(prod.id) || [];
            const targetWh = whStocks.find(w => w.warehouse.trim().toLowerCase() === targetWhNameLower);
            const whStock = targetWh?.stock ?? 0;

            if (whStock > 0) {
                totalWarehouseStock += whStock;
                const matchesSearch = !search || prod.name.toLowerCase().includes(search) || prod.category?.name.toLowerCase().includes(search) || (prod.subCategory?.prefix && prod.subCategory.prefix.toLowerCase().includes(search));
                if (matchesSearch) {
                    warehouseProducts.push({
                        id: prod.id,
                        name: prod.name,
                        baseName: prod.baseName,
                        sizeValue: prod.sizeValue,
                        price: Number(prod.price),
                        warehouseStock: whStock,
                        totalStock: Number(prod.currentStock),
                        categoryName: prod.category?.name ?? '—',
                        subCategoryPrefix: prod.subCategory?.prefix ?? '—',
                        brandGroup: prod.subCategory?.brandGroup ?? null,
                    });
                }
            }
        }

        const totalMatched = warehouseProducts.length;
        const paginatedProducts = warehouseProducts.slice((page - 1) * limit, page * limit);

        res.json({
            warehouse: {
                id: warehouse.id,
                name: warehouse.name,
                createdAt: warehouse.createdAt,
            },
            totalWarehouseStock,
            totalWarehouseProducts: totalMatched,
            products: paginatedProducts,
            page,
            total: totalMatched,
            totalPages: Math.ceil(totalMatched / limit) || 1,
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

router.get('/:id/pdf', async (req: Request, res: Response) => {
    try {
        const identifier = req.params.id;
        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
        const colors = getPdfColors(printMode);

        const warehouse = await prisma.warehouse.findFirst({
            where: {
                OR: [
                    { id: identifier },
                    { name: identifier },
                ],
            },
        });
        if (!warehouse) return res.status(404).json({ error: 'Warehouse not found' });

        const products = await prisma.product.findMany({
            where: { isActive: true },
            include: {
                category: { select: { name: true } },
                subCategory: { select: { prefix: true } },
            },
            orderBy: [{ name: 'asc' }],
        });

        const items: any[] = [];
        let totalStockInWh = 0;

        for (const prod of products) {
            const whStocks = await getProductWarehouseStocks(prod.id);
            const targetWh = whStocks.find(w => w.warehouse.trim().toLowerCase() === warehouse.name.trim().toLowerCase());
            const whStock = targetWh?.stock ?? 0;
            if (whStock > 0) {
                totalStockInWh += whStock;
                items.push({
                    name: prod.name,
                    category: prod.category?.name ?? '—',
                    subCategory: prod.subCategory?.prefix ?? '—',
                    warehouseStock: whStock,
                    price: Number(prod.price),
                });
            }
        }

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        const safeName = warehouse.name.replace(/[^a-z0-9]/gi, '-').toLowerCase();
        res.setHeader('Content-Disposition', `attachment; filename=warehouse-${safeName}-stock.pdf`);
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, `Warehouse Inventory: ${warehouse.name}`, printMode);
        doc.moveDown(0.6);
        doc.font('Helvetica-Bold').fontSize(14).fillColor(colors.primary).text(`Warehouse: ${warehouse.name}`);
        doc.moveDown(0.2);
        doc.font('Helvetica').fontSize(10).fillColor(colors.muted).text(`Generated: ${new Date().toLocaleString('en-PK')}`);
        doc.font('Helvetica').fontSize(10).fillColor(colors.muted).text(`Total Unique Products: ${items.length} | Total Stock Quantity: ${totalStockInWh.toLocaleString('en-PK')}`);
        doc.moveDown(0.8);

        const pageBottomY = doc.page.height - doc.page.margins.bottom - 60;
        const drawHeader = (y: number) => {
            doc.font('Helvetica-Bold').fontSize(9).fillColor(colors.primary);
            doc.text('Product Name', 50, y, { width: 180 });
            doc.text('Category', 230, y, { width: 110 });
            doc.text('Sub-Cat', 340, y, { width: 70 });
            doc.text('Price (Rs.)', 410, y, { width: 70, align: 'right' });
            doc.text('Wh Stock', 480, y, { width: 70, align: 'right' });
            doc.moveTo(50, y + 14).lineTo(550, y + 14).strokeColor(colors.line).lineWidth(0.9).stroke();
        };

        let y = doc.y;
        drawHeader(y);
        y += 20;

        for (const item of items) {
            if (y + 20 > pageBottomY) {
                doc.addPage({ size: 'A4', margin: 50 });
                y = 50;
                drawHeader(y);
                y += 20;
            }

            doc.font('Helvetica').fontSize(9).fillColor(colors.text);
            doc.text(item.name, 50, y, { width: 180, ellipsis: true });
            doc.text(item.category, 230, y, { width: 110, ellipsis: true });
            doc.text(item.subCategory, 340, y, { width: 70 });
            doc.text(item.price.toFixed(2), 410, y, { width: 70, align: 'right' });
            doc.font('Helvetica-Bold').text(String(item.warehouseStock), 480, y, { width: 70, align: 'right' });

            y += 18;
            doc.moveTo(50, y - 4).lineTo(550, y - 4).strokeColor(colors.rowLine).lineWidth(0.7).stroke();
        }

        drawPdfFooter(doc, printMode);
        doc.end();
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

router.get('/:id', async (req: Request, res: Response) => {
    try {
        const warehouse = await prisma.warehouse.findFirst({
            where: {
                OR: [
                    { id: req.params.id },
                    { name: req.params.id },
                ],
            },
        });
        if (!warehouse) return res.status(404).json({ error: 'Warehouse not found' });
        res.json(warehouse);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

router.post('/', async (req: Request, res: Response) => {
    try {
        const { name } = req.body;
        if (!name || !String(name).trim()) {
            return res.status(400).json({ error: 'Warehouse name is required' });
        }

        const warehouse = await prisma.warehouse.create({
            data: {
                name: String(name).trim(),
            },
        });

        res.status(201).json(warehouse);
    } catch (error: any) {
        res.status(400).json({ error: safeClientError(error) });
    }
});

router.put('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id;
        const { name } = req.body;

        const warehouse = await prisma.warehouse.update({
            where: { id },
            data: {
                ...(name !== undefined && { name: String(name).trim() }),
            },
        });

        res.json(warehouse);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

router.delete('/:id', async (req: Request, res: Response) => {
    try {
        await prisma.warehouse.delete({ where: { id: req.params.id } });
        res.json({ message: 'Warehouse deleted' });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

export default router;
