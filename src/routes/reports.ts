import { Router, Request, Response } from 'express';
import PDFDocument from 'pdfkit';
import { drawPdfFooter, drawPdfLetterhead, ensureSpaceForFooter, resolvePdfTheme, getPdfColors } from '../lib/pdf-branding';
import {
    getReportSummary,
    getDailyStockIn,
    getDailyStockOut,
    getDailyRevenue,
    getStockMovementBreakdown,
} from '../lib/reports';
import prisma from '../lib/db';
import { calculateStockStatus } from '../lib/status';

const router = Router();

// GET report summary
router.get('/summary', async (req: Request, res: Response) => {
    try {
        const { from, to } = req.query;
        if (!from || !to) {
            return res.status(400).json({ error: 'from and to date params are required' });
        }
        const summary = await getReportSummary(new Date(from as string), new Date(to as string));
        res.json(summary);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET total sales amount (defaults to today, or use explicit from/to)
router.get('/sales-total', async (req: Request, res: Response) => {
    try {
        const fromRaw = typeof req.query.from === 'string' ? req.query.from.trim() : '';
        const toRaw = typeof req.query.to === 'string' ? req.query.to.trim() : '';

        const useToday = !fromRaw && !toRaw;
        if (!useToday && (!fromRaw || !toRaw)) {
            return res.status(400).json({ error: 'from and to must both be provided' });
        }

        const today = new Date().toISOString().split('T')[0];
        const fromLabel = useToday ? today : fromRaw;
        const toLabel = useToday ? today : toRaw;

        const fromDate = new Date(fromLabel);
        const toDateExclusive = new Date(toLabel);
        if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDateExclusive.getTime())) {
            return res.status(400).json({ error: 'Invalid from/to date' });
        }
        toDateExclusive.setDate(toDateExclusive.getDate() + 1);

        const where = {
            saleDate: {
                gte: fromDate,
                lt: toDateExclusive,
            },
        };

        const returnWhere = {
            returnDate: {
                gte: fromDate,
                lt: toDateExclusive,
            },
        };

        const [aggregate, totalInvoices, returnAggregate] = await Promise.all([
            prisma.sale.aggregate({ where, _sum: { totalAmount: true } }),
            prisma.sale.count({ where }),
            prisma.saleReturn.aggregate({ where: returnWhere, _sum: { totalAmount: true } }),
        ]);

        const totalSalesAmount = Number(aggregate._sum.totalAmount ?? 0) - Number(returnAggregate._sum.totalAmount ?? 0);

        res.json({
            from: fromLabel,
            to: toLabel,
            totalInvoices,
            totalSalesAmount,
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET daily stock in
router.get('/daily-stock-in', async (req: Request, res: Response) => {
    try {
        const { from, to } = req.query;
        if (!from || !to) {
            return res.status(400).json({ error: 'from and to date params are required' });
        }
        const data = await getDailyStockIn(new Date(from as string), new Date(to as string));
        res.json(data);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET daily stock out
router.get('/daily-stock-out', async (req: Request, res: Response) => {
    try {
        const { from, to } = req.query;
        if (!from || !to) {
            return res.status(400).json({ error: 'from and to date params are required' });
        }
        const data = await getDailyStockOut(new Date(from as string), new Date(to as string));
        res.json(data);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET daily revenue
router.get('/daily-revenue', async (req: Request, res: Response) => {
    try {
        const { from, to } = req.query;
        if (!from || !to) {
            return res.status(400).json({ error: 'from and to date params are required' });
        }
        const data = await getDailyRevenue(new Date(from as string), new Date(to as string));
        res.json(data);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET stock movement breakdown
router.get('/movements', async (req: Request, res: Response) => {
    try {
        const { from, to } = req.query;
        if (!from || !to) {
            return res.status(400).json({ error: 'from and to date params are required' });
        }
        const data = await getStockMovementBreakdown(new Date(from as string), new Date(to as string));
        res.json(data);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET all customers report
router.get('/customers/all', async (req: Request, res: Response) => {
    try {
        const city = req.query.city ? String(req.query.city).trim() : '';
        const page = parseInt(String(req.query.page ?? '1'), 10) || 1;
        const limitRaw = parseInt(String(req.query.limit ?? '50'), 10) || 50;
        if (limitRaw < 1) return res.status(400).json({ error: 'limit must be at least 1' });
        if (limitRaw > 500) return res.status(400).json({ error: 'limit too high. Maximum allowed is 500 rows per request.' });
        const limit = limitRaw;
        const where: any = {};
        if (city) {
            where.city = { contains: city };
        }

        const [customers, total] = await Promise.all([
            prisma.customer.findMany({
                where,
                orderBy: [{ customerNumber: 'asc' }, { createdAt: 'asc' }],
                skip: (page - 1) * limit,
                take: limit,
                select: {
                    id: true,
                    customerNumber: true,
                    name: true,
                    city: true,
                    cell: true,
                    phone: true,
                    openingBalance: true,
                    createdAt: true,
                },
            }),
            prisma.customer.count({ where }),
        ]);

        res.json({
            customers,
            total,
            page,
            totalPages: Math.max(1, Math.ceil(total / limit)),
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET customers by city report
router.get('/customers/by-city', async (req: Request, res: Response) => {
    try {
        const city = req.query.city ? String(req.query.city).trim() : '';
        const page = parseInt(String(req.query.page ?? '1'), 10) || 1;
        const limitRaw = parseInt(String(req.query.limit ?? '50'), 10) || 50;
        if (limitRaw < 1) return res.status(400).json({ error: 'limit must be at least 1' });
        if (limitRaw > 500) return res.status(400).json({ error: 'limit too high. Maximum allowed is 500 rows per request.' });
        const limit = limitRaw;
        if (!city) {
            return res.status(400).json({ error: 'city query param is required' });
        }

        const where = { city: { equals: city } };
        const [customers, total] = await Promise.all([
            prisma.customer.findMany({
                where,
                orderBy: [{ customerNumber: 'asc' }, { createdAt: 'asc' }],
                skip: (page - 1) * limit,
                take: limit,
                select: {
                    id: true,
                    customerNumber: true,
                    name: true,
                    city: true,
                    cell: true,
                    phone: true,
                    openingBalance: true,
                    createdAt: true,
                },
            }),
            prisma.customer.count({ where }),
        ]);

        res.json({
            city,
            customers,
            total,
            page,
            totalPages: Math.max(1, Math.ceil(total / limit)),
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET all products report
router.get('/products/all', async (req: Request, res: Response) => {
    try {
        const search = req.query.search ? String(req.query.search).trim() : '';
        const page = parseInt(String(req.query.page ?? '1'), 10) || 1;
        const limitRaw = parseInt(String(req.query.limit ?? '50'), 10) || 50;
        if (limitRaw < 1) return res.status(400).json({ error: 'limit must be at least 1' });
        if (limitRaw > 500) return res.status(400).json({ error: 'limit too high. Maximum allowed is 500 rows per request.' });
        const limit = limitRaw;

        const where: any = { isActive: true };
        if (search) {
            where.name = { contains: search };
        }

        const [products, total] = await Promise.all([
            prisma.product.findMany({
                where,
                orderBy: { name: 'asc' },
                skip: (page - 1) * limit,
                take: limit,
                include: {
                    category: { select: { name: true } },
                    subCategory: { select: { prefix: true } },
                },
            }),
            prisma.product.count({ where }),
        ]);

        const rows = products.map((product) => ({
            ...product,
            stockStatus: calculateStockStatus(
                product.currentStock,
                product.lowThreshold,
                product.mediumThreshold,
                product.highThreshold,
            ),
        }));

        res.json({
            products: rows,
            total,
            page,
            totalPages: Math.max(1, Math.ceil(total / limit)),
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET products by stock threshold report
router.get('/products/by-threshold', async (req: Request, res: Response) => {
    try {
        const levelRaw = req.query.level ? String(req.query.level).toUpperCase() : '';
        const search = req.query.search ? String(req.query.search).trim() : '';
        const categoryId = req.query.categoryId ? String(req.query.categoryId).trim() : '';
        const subCategoryPrefix = req.query.subCategoryPrefix ? String(req.query.subCategoryPrefix).trim() : '';
        const from = req.query.from ? String(req.query.from).trim() : '';
        const to = req.query.to ? String(req.query.to).trim() : '';
        const page = parseInt(String(req.query.page ?? '1'), 10) || 1;
        const limitRaw = parseInt(String(req.query.limit ?? '50'), 10) || 50;
        if (limitRaw < 1) return res.status(400).json({ error: 'limit must be at least 1' });
        if (limitRaw > 500) return res.status(400).json({ error: 'limit too high. Maximum allowed is 500 rows per request.' });
        const limit = limitRaw;

        if (!['HIGH', 'MEDIUM', 'LOW'].includes(levelRaw)) {
            return res.status(400).json({ error: 'level must be HIGH, MEDIUM, or LOW' });
        }

        const where: any = { isActive: true };
        if (search) {
            where.name = { contains: search };
        }
        if (categoryId) {
            where.categoryId = categoryId;
        }
        if (subCategoryPrefix) {
            where.subCategory = {
                prefix: { equals: subCategoryPrefix },
            };
        }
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
            orderBy: { name: 'asc' },
            include: {
                category: { select: { name: true } },
                subCategory: { select: { prefix: true } },
            },
        });

        const rows = products
            .map((product) => ({
                ...product,
                stockStatus: calculateStockStatus(
                    product.currentStock,
                    product.lowThreshold,
                    product.mediumThreshold,
                    product.highThreshold,
                ),
            }))
            .filter((product) => product.stockStatus === levelRaw);

        const total = rows.length;
        const paginatedRows = rows.slice((page - 1) * limit, page * limit);

        res.json({
            level: levelRaw,
            products: paginatedRows,
            total,
            page,
            totalPages: Math.max(1, Math.ceil(total / limit)),
            from: from || undefined,
            to: to || undefined,
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET customer + product sales report for selected dates
router.get('/customer-product-sales', async (req: Request, res: Response) => {
    try {
        const customerId = req.query.customerId ? String(req.query.customerId) : '';
        const productId = req.query.productId ? String(req.query.productId) : '';
        const from = req.query.from ? String(req.query.from) : '';
        const to = req.query.to ? String(req.query.to) : '';
        const page = parseInt(String(req.query.page ?? '1'), 10) || 1;
        const limitRaw = parseInt(String(req.query.limit ?? '50'), 10) || 50;
        if (limitRaw < 1) return res.status(400).json({ error: 'limit must be at least 1' });
        if (limitRaw > 500) return res.status(400).json({ error: 'limit too high. Maximum allowed is 500 rows per request.' });
        const limit = limitRaw;

        if (!customerId || !productId || !from || !to) {
            return res.status(400).json({ error: 'customerId, productId, from and to are required' });
        }

        const [customer, product] = await Promise.all([
            prisma.customer.findUnique({ where: { id: customerId }, select: { id: true, name: true, customerNumber: true } }),
            prisma.product.findUnique({
                where: { id: productId },
                select: {
                    id: true,
                    name: true,
                    category: { select: { name: true } },
                    subCategory: { select: { prefix: true } },
                },
            }),
        ]);

        if (!customer) return res.status(404).json({ error: 'Customer not found' });
        if (!product) return res.status(404).json({ error: 'Product not found' });

        const fromDate = new Date(from);
        const toDateExclusive = new Date(to);
        toDateExclusive.setDate(toDateExclusive.getDate() + 1);

        const where = {
            productId,
            sale: {
                customerName: customer.name,
                saleDate: {
                    gte: fromDate,
                    lt: toDateExclusive,
                },
            },
        };

        const [items, totalRows, totals] = await Promise.all([
            prisma.saleItem.findMany({
                where,
                include: {
                    sale: {
                        select: {
                            id: true,
                            invoiceNumber: true,
                            saleDate: true,
                            customerName: true,
                        },
                    },
                },
                orderBy: { sale: { saleDate: 'asc' } },
                skip: (page - 1) * limit,
                take: limit,
            }),
            prisma.saleItem.count({ where }),
            prisma.saleItem.aggregate({
                where,
                _sum: { quantity: true, subtotal: true },
            }),
        ]);

        res.json({
            customer,
            product,
            from,
            to,
            page,
            totalPages: Math.max(1, Math.ceil(totalRows / limit)),
            totalRows,
            totalQuantity: totals._sum.quantity ?? 0,
            totalSalesAmount: Number(totals._sum.subtotal ?? 0),
            sales: items.map((item) => ({
                saleId: item.sale.id,
                invoiceNumber: item.sale.invoiceNumber,
                saleDate: item.sale.saleDate,
                customerName: item.sale.customerName,
                quantity: item.quantity,
                unitPrice: Number(item.unitPrice),
                subtotal: Number(item.subtotal),
            })),
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET customer + product sales report PDF (stream-only)
router.get('/customer-product-sales/pdf', async (req: Request, res: Response) => {
    try {
        const customerId = req.query.customerId ? String(req.query.customerId) : '';
        const productId = req.query.productId ? String(req.query.productId) : '';
        const from = req.query.from ? String(req.query.from) : '';
        const to = req.query.to ? String(req.query.to) : '';
        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
        const colors = getPdfColors(printMode);

        if (!customerId || !productId || !from || !to) {
            return res.status(400).json({ error: 'customerId, productId, from and to are required' });
        }

        const [customer, product] = await Promise.all([
            prisma.customer.findUnique({ where: { id: customerId }, select: { id: true, name: true, customerNumber: true } }),
            prisma.product.findUnique({
                where: { id: productId },
                select: {
                    id: true,
                    name: true,
                    category: { select: { name: true } },
                    subCategory: { select: { prefix: true } },
                },
            }),
        ]);

        if (!customer) return res.status(404).json({ error: 'Customer not found' });
        if (!product) return res.status(404).json({ error: 'Product not found' });

        const fromDate = new Date(from);
        const toDateExclusive = new Date(to);
        toDateExclusive.setDate(toDateExclusive.getDate() + 1);

        const where = {
            productId,
            sale: {
                customerName: customer.name,
                saleDate: {
                    gte: fromDate,
                    lt: toDateExclusive,
                },
            },
        };

        const [items, totals] = await Promise.all([
            prisma.saleItem.findMany({
                where,
                include: {
                    sale: {
                        select: {
                            invoiceNumber: true,
                            saleDate: true,
                        },
                    },
                },
                orderBy: { sale: { saleDate: 'asc' } },
            }),
            prisma.saleItem.aggregate({
                where,
                _sum: { quantity: true, subtotal: true },
            }),
        ]);

        const totalQuantity = totals._sum.quantity ?? 0;
        const totalSalesAmount = Number(totals._sum.subtotal ?? 0);

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        const safeCustomer = customer.name.replace(/[^a-z0-9]/gi, '-').toLowerCase();
        const safeProduct = product.name.replace(/[^a-z0-9]/gi, '-').toLowerCase();
        res.setHeader('Content-Disposition', `attachment; filename=customer-product-sales-${safeCustomer}-${safeProduct}.pdf`);
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, 'Customer Product Sales Report', printMode);
        doc.fontSize(18).font('Helvetica-Bold').fillColor(colors.primary).text('Customer Product Sales Report');
        doc.moveDown(0.6);
        doc.fontSize(11).font('Helvetica').fillColor(colors.text);
        const customerLabel = customer.customerNumber > 0 ? `#${customer.customerNumber} ${customer.name}` : customer.name;
        doc.text(`Customer: ${customerLabel}`);
        doc.text(`Product: ${product.name}`);
        doc.text(`Category: ${product.category?.name ?? '-'}${product.subCategory?.prefix ? ` • ${product.subCategory.prefix}` : ''}`);
        doc.text(`Period: ${from} to ${to}`);
        doc.text(`Generated: ${new Date().toLocaleString('en-PK')}`);
        doc.moveDown(0.8);

        doc.font('Helvetica-Bold').fillColor(colors.primary);
        doc.text('Invoice', 50, doc.y, { width: 85 });
        doc.text('Date', 140, doc.y, { width: 120 });
        doc.text('Qty', 270, doc.y, { width: 70, align: 'right' });
        doc.text('Unit Price (Rs.)', 345, doc.y, { width: 95, align: 'right' });
        doc.text('Subtotal (Rs.)', 445, doc.y, { width: 100, align: 'right' });
        doc.moveDown(0.3);
        doc.moveTo(50, doc.y).lineTo(550, doc.y).strokeColor(colors.line).lineWidth(0.9).stroke();
        doc.moveDown(0.4);

        doc.font('Helvetica').fontSize(10).fillColor(colors.text);
        for (const item of items) {
            const rowY = doc.y;
            doc.text(`#${item.sale.invoiceNumber}`, 50, rowY, { width: 85 });
            doc.text(new Date(item.sale.saleDate).toLocaleDateString('en-PK', { day: '2-digit', month: 'short', year: 'numeric' }), 140, rowY, { width: 120 });
            doc.text(String(item.quantity), 270, rowY, { width: 70, align: 'right' });
            doc.text(Number(item.unitPrice).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), 345, rowY, { width: 95, align: 'right' });
            doc.text(Number(item.subtotal).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), 445, rowY, { width: 100, align: 'right' });

            const rowDividerY = rowY + 14;
            doc.moveTo(50, rowDividerY).lineTo(550, rowDividerY).strokeColor(colors.rowLine).lineWidth(0.7).stroke();
            doc.y = rowDividerY + 3;

            if (doc.y > 720) {
                doc.addPage();
            }
        }

        doc.moveDown(0.6);
        doc.moveTo(330, doc.y).lineTo(550, doc.y).strokeColor(colors.accent).lineWidth(1.2).stroke();
        doc.moveDown(0.4);
        doc.font('Helvetica-Bold').fontSize(11);
        doc.text(`Total Quantity: ${totalQuantity}`, 330, doc.y, { width: 220, align: 'right' });
        doc.text(`Total Sales Amount: Rs. ${totalSalesAmount.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, 330, doc.y, { width: 220, align: 'right' });

        ensureSpaceForFooter(doc);
        drawPdfFooter(doc, printMode);
        doc.end();
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET product sales report for selected dates
router.get('/products/:productId/sales', async (req: Request, res: Response) => {
    try {
        const productId = req.params.productId as string;
        const from = req.query.from ? String(req.query.from) : '';
        const to = req.query.to ? String(req.query.to) : '';
        const page = parseInt(String(req.query.page ?? '1'), 10) || 1;
        const limitRaw = parseInt(String(req.query.limit ?? '50'), 10) || 50;
        if (limitRaw < 1) return res.status(400).json({ error: 'limit must be at least 1' });
        if (limitRaw > 500) return res.status(400).json({ error: 'limit too high. Maximum allowed is 500 rows per request.' });
        const limit = limitRaw;

        if (!from || !to) {
            return res.status(400).json({ error: 'from and to date params are required' });
        }

        const product = await prisma.product.findUnique({
            where: { id: productId },
            select: { id: true, name: true },
        });
        if (!product) return res.status(404).json({ error: 'Product not found' });

        const fromDate = new Date(from);
        const toDateExclusive = new Date(to);
        toDateExclusive.setDate(toDateExclusive.getDate() + 1);

        const where = {
            productId,
            sale: {
                saleDate: {
                    gte: fromDate,
                    lt: toDateExclusive,
                },
            },
        };

        const [items, totalInvoices, totals] = await Promise.all([
            prisma.saleItem.findMany({
                where,
                include: {
                    sale: {
                        select: {
                            id: true,
                            invoiceNumber: true,
                            saleDate: true,
                            customerName: true,
                        },
                    },
                },
                orderBy: { sale: { saleDate: 'asc' } },
                skip: (page - 1) * limit,
                take: limit,
            }),
            prisma.saleItem.count({ where }),
            prisma.saleItem.aggregate({
                where,
                _sum: {
                    quantity: true,
                    subtotal: true,
                },
            }),
        ]);

        const totalQuantity = totals._sum.quantity ?? 0;
        const totalSalesAmount = Number(totals._sum.subtotal ?? 0);

        res.json({
            product,
            from,
            to,
            totalInvoices,
            totalQuantity,
            totalSalesAmount,
            page,
            totalPages: Math.max(1, Math.ceil(totalInvoices / limit)),
            sales: items.map((item) => ({
                saleId: item.sale.id,
                invoiceNumber: item.sale.invoiceNumber,
                saleDate: item.sale.saleDate,
                customerName: item.sale.customerName,
                quantity: item.quantity,
                unitPrice: item.unitPrice,
                subtotal: item.subtotal,
            })),
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

export default router;
