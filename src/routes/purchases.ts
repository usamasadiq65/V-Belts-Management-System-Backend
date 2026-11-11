import { safeClientError } from '../lib/safeClientError';
import { Router, Request, Response } from 'express';
import PDFDocument from 'pdfkit';
import { Decimal } from '@prisma/client/runtime/library';
import prisma from '../lib/db';
import { createPurchase } from '../lib/transactions';
import { drawPdfFooter, drawPdfLetterhead, resolvePdfTheme, getPdfColors } from '../lib/pdf-branding';

function extractMultiplier(baseName: string): number {
    const m = baseName.match(/^(\d+)/);
    return m ? parseInt(m[1], 10) : 1;
}

function inferLegacyFormulaFromCategoryName(categoryName: string): string {
    const cat = categoryName.toLowerCase().trim();
    if (cat.includes('timing')) return 'DIRECT_INPUT';
    if (cat.includes('pk')) return 'MULTIPLIER_SIZE_MM';
    if (cat.includes('cogged banded') || cat.includes('cogged-banded')) return 'MULTIPLIER_SIZE';
    return 'SIZE_ONLY';
}

function getProductInchesPerPiece(product: any): number {
    if (!product) return 0;
    const size = product.sizeValue ?? 0;
    const multiplier = extractMultiplier(product.baseName ?? '');
    const formula = product.category?.formula ?? inferLegacyFormulaFromCategoryName(product.category?.name ?? '');

    if (formula === 'MULTIPLIER_SIZE_MM') {
        return (multiplier * size) / 25.4;
    }
    if (formula === 'MULTIPLIER_SIZE') {
        return multiplier * size;
    }
    if (formula === 'SIZE_MM_QUANTITY') {
        return size / 25.4;
    }
    if (formula === 'DIRECT_INPUT') {
        return 1;
    }
    return size; // SIZE_ONLY
}

const router = Router();

// POST create purchase
router.post('/', async (req: Request, res: Response) => {
    try {
        const { vendorName, warehouse, items, purchaseDate, invoiceNumber, remarks, modeOfPurchase, bookingNo, bookingCompany } = req.body;
        if (!vendorName || !warehouse || !items || !items.length) {
            return res.status(400).json({ error: 'vendorName, warehouse and items are required' });
        }

        for (const item of items) {
            if (!item.productId || item.quantity == null || item.unitPrice == null) {
                return res.status(400).json({ error: 'Each item must have productId, quantity and unitPrice' });
            }
        }

        const parsedInvoiceNumber =
            invoiceNumber === undefined || invoiceNumber === null || invoiceNumber === ''
                ? undefined
                : Number(invoiceNumber);

        if (parsedInvoiceNumber !== undefined && (!Number.isInteger(parsedInvoiceNumber) || parsedInvoiceNumber <= 0)) {
            return res.status(400).json({ error: 'invoiceNumber must be a positive integer' });
        }

        const parsedBookingNo = bookingNo !== undefined && bookingNo !== null && bookingNo !== '' ? Number(bookingNo) : undefined;

        const purchase = await createPurchase(
            String(vendorName),
            String(warehouse),
            items,
            purchaseDate ? new Date(purchaseDate) : undefined,
            parsedInvoiceNumber,
            remarks || undefined,
            modeOfPurchase || undefined,
            parsedBookingNo,
            bookingCompany || undefined,
        );

        res.status(201).json(purchase);
    } catch (error: any) {
        res.status(400).json({ error: safeClientError(error) });
    }
});

// GET all purchases with pagination
router.get('/', async (req: Request, res: Response) => {
    try {
        const page = parseInt(req.query.page as string) || 1;
        const limitRaw = parseInt(req.query.limit as string) || 100;
        if (limitRaw < 1) return res.status(400).json({ error: 'limit must be at least 1' });
        if (limitRaw > 200) return res.status(400).json({ error: 'limit too high. Maximum allowed is 200 rows per request.' });
        const limit = limitRaw;

        const from = req.query.from as string;
        const to = req.query.to as string;
        const vendorName = req.query.vendorName as string;
        const vendorId = req.query.vendorId as string;
        const warehouse = req.query.warehouse as string;
        const invoiceNumber = req.query.invoiceNumber as string;

        const where: any = {};

        if (from || to) {
            where.purchaseDate = {};
            if (from) where.purchaseDate.gte = new Date(from);
            if (to) {
                const toDate = new Date(to);
                toDate.setDate(toDate.getDate() + 1);
                where.purchaseDate.lt = toDate;
            }
        }

        if (vendorId) {
            const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { name: true } });
            if (!vendor) return res.status(404).json({ error: 'Vendor not found' });
            where.vendorName = vendor.name;
        }

        if (vendorName) {
            where.vendorName = { contains: vendorName };
        }

        if (warehouse) {
            where.warehouse = { contains: warehouse };
        }

        if (invoiceNumber && !Number.isNaN(Number(invoiceNumber))) {
            where.invoiceNumber = Number(invoiceNumber);
        }

        const [purchases, total] = await Promise.all([
            prisma.purchase.findMany({
                where,
                include: {
                    items: {
                        include: { product: { select: { name: true } } },
                    },
                },
                orderBy: { createdAt: 'desc' },
                skip: (page - 1) * limit,
                take: limit,
            }),
            prisma.purchase.count({ where }),
        ]);

        res.json({
            purchases,
            total,
            page,
            totalPages: Math.ceil(total / limit),
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET next auto invoice number for a vendor
router.get('/next-invoice', async (req: Request, res: Response) => {
    try {
        const vendorName = String(req.query.vendorName ?? '').trim();
        if (!vendorName) {
            return res.status(400).json({ error: 'vendorName is required' });
        }

        const rows = await prisma.purchase.findMany({
            where: { vendorName },
            select: { invoiceNumber: true },
        });

        const used = new Set(
            rows
                .map((row) => Number(row.invoiceNumber))
                .filter((n) => Number.isInteger(n) && n > 0),
        );

        let nextAutoInvoice = 1;
        while (used.has(nextAutoInvoice)) nextAutoInvoice += 1;

        res.json({ vendorName, nextAutoInvoice });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET purchases summary totals (supports vendor/date filters)
router.get('/summary', async (req: Request, res: Response) => {
    try {
        const from = req.query.from as string;
        const to = req.query.to as string;
        const vendorId = req.query.vendorId as string;

        const where: any = {};
        if (from || to) {
            where.purchaseDate = {};
            if (from) where.purchaseDate.gte = new Date(from);
            if (to) {
                const toDate = new Date(to);
                toDate.setDate(toDate.getDate() + 1);
                where.purchaseDate.lt = toDate;
            }
        }
        if (vendorId) {
            const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { name: true } });
            if (!vendor) return res.status(404).json({ error: 'Vendor not found' });
            where.vendorName = vendor.name;
        }

        const [count, aggregate] = await Promise.all([
            prisma.purchase.count({ where }),
            prisma.purchase.aggregate({ where, _sum: { totalAmount: true } }),
        ]);

        const totalAmount = parseFloat((aggregate._sum.totalAmount ?? new Decimal(0)).toString());

        res.json({
            totalPurchases: count,
            totalAmount,
            vendorId: vendorId ?? null,
            from: from ?? null,
            to: to ?? null,
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET vendor purchases PDF in date range (stream-only)
router.get('/pdf/vendor/:vendorId', async (req: Request, res: Response) => {
    try {
        const vendorId = String(req.params.vendorId);
        const from = req.query.from ? String(req.query.from) : undefined;
        const to = req.query.to ? String(req.query.to) : undefined;
        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
        const colors = getPdfColors(printMode);

        const vendor = await prisma.vendor.findUnique({
            where: { id: vendorId },
            select: { name: true, vendorNumber: true },
        });
        if (!vendor) return res.status(404).json({ error: 'Vendor not found' });

        const where: any = { vendorName: vendor.name };
        if (from || to) {
            where.purchaseDate = {};
            if (from) where.purchaseDate.gte = new Date(from);
            if (to) {
                const toDate = new Date(to);
                toDate.setDate(toDate.getDate() + 1);
                where.purchaseDate.lt = toDate;
            }
        }

        const [purchases, aggregate] = await Promise.all([
            prisma.purchase.findMany({
                where,
                include: {
                    items: {
                        include: { product: { select: { name: true } } },
                    },
                },
                orderBy: { purchaseDate: 'asc' },
            }),
            prisma.purchase.aggregate({ where, _sum: { totalAmount: true } }),
        ]);

        const totalAmount = parseFloat((aggregate._sum.totalAmount ?? new Decimal(0)).toString());

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        const safe = vendor.name.replace(/[^a-z0-9]/gi, '-').toLowerCase();
        res.setHeader('Content-Disposition', `attachment; filename=purchases-${safe}.pdf`);
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, 'Vendor Purchases Report', printMode);
        doc.moveDown(0.6);
        doc.font('Helvetica').fontSize(10).fillColor(colors.muted).text(`Generated: ${new Date().toLocaleString('en-PK')}`, 50, doc.y);
        const vendorLabel = vendor.vendorNumber > 0 ? `#${vendor.vendorNumber} ${vendor.name}` : vendor.name;
        doc.moveDown(0.15);
        doc.text(`Vendor: ${vendorLabel}`, 50, doc.y);
        const periodLabel = from && to ? `${from} to ${to}` : from ? `From ${from}` : to ? `Up to ${to}` : 'All dates';
        doc.text(`Period: ${periodLabel}`, 50, doc.y);
        doc.text(`Total purchases: ${purchases.length}`, 50, doc.y);
        doc.text(`Total amount: Rs. ${totalAmount.toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, 50, doc.y);
        doc.moveDown(0.7);

        const xDate = 50;
        const xInvoice = 122;
        const xWarehouse = 190;
        const xItems = 310;
        const xAmount = 350;
        const xProducts = 430;
        const pageBottomY = doc.page.height - doc.page.margins.bottom - 60;

        const drawHeader = (y: number) => {
            doc.font('Helvetica-Bold').fontSize(9).fillColor(colors.primary)
                .text('Date', xDate, y)
                .text('Invoice #', xInvoice, y)
                .text('Warehouse', xWarehouse, y)
                .text('Items', xItems, y, { width: 36, align: 'right' })
                .text('Amount', xAmount, y, { width: 76, align: 'right' })
                .text('Products', xProducts, y, { width: 120, ellipsis: true });
            doc.moveTo(50, y + 14).lineTo(550, y + 14).strokeColor(colors.line).lineWidth(0.9).stroke();
        };

        let y = doc.y;
        drawHeader(y);
        y += 20;

        for (const purchase of purchases) {
            const productNames = purchase.items.map((item) => item.product.name).join(', ') || '-';
            const lineHeight = Math.max(
                doc.heightOfString(productNames, { width: 120 }),
                14,
            );

            if (y + lineHeight + 8 > pageBottomY) {
                doc.addPage({ size: 'A4', margin: 50 });
                y = 50;
                drawHeader(y);
                y += 20;
            }

            doc.font('Helvetica').fontSize(8.4).fillColor(colors.text)
                .text(new Date(purchase.purchaseDate).toLocaleDateString('en-PK'), xDate, y, { width: 68 })
                .text(`#${purchase.invoiceNumber}`, xInvoice, y, { width: 62 })
                .text(purchase.warehouse, xWarehouse, y, { width: 116, ellipsis: true })
                .text(String(purchase.items.length), xItems, y, { width: 36, align: 'right' })
                .text(Number(purchase.totalAmount).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), xAmount, y, { width: 76, align: 'right' })
                .text(productNames, xProducts, y, { width: 120, ellipsis: true });

            y += lineHeight + 8;
            doc.moveTo(50, y - 4).lineTo(550, y - 4).strokeColor(colors.rowLine).lineWidth(0.7).stroke();
        }

        drawPdfFooter(doc, printMode);
        doc.end();
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET invoice PDF for a purchase
router.get('/:id/invoice', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
        const colors = getPdfColors(printMode);

        const purchase = await prisma.purchase.findUnique({
            where: { id },
            include: {
                items: {
                    include: {
                        product: {
                            include: {
                                category: true,
                                subCategory: true,
                            },
                        },
                    },
                },
            },
        });

        if (!purchase) return res.status(404).json({ error: 'Purchase not found' });

        const vendor = await prisma.vendor.findFirst({ where: { name: purchase.vendorName } });
        const vendorAddress = vendor ? [vendor.homeAddress, vendor.city].filter(Boolean).join(', ') : undefined;
        const vendorCell = vendor?.cell || undefined;
        const vendorPhone = vendor?.phone || undefined;

        const uniqueWarehouses = Array.from(new Set(purchase.items.map((item: any) => item.warehouse?.trim()).filter(Boolean)));
        const derivedWarehouse = purchase.warehouse?.trim() || uniqueWarehouses.join(', ');

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename=purchase-invoice-${purchase.id}.pdf`);
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, 'Purchase Invoice', printMode);
        doc.moveDown(0.6);

        const metaY = doc.y;
        doc.fontSize(10).font('Helvetica-Bold').fillColor(colors.text);
        doc.text('Invoice No:', 50, metaY, { continued: true }).font('Helvetica').text('  #' + String(purchase.invoiceNumber));
        doc.font('Helvetica-Bold').text('Date:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + new Date(purchase.purchaseDate).toLocaleDateString('en-PK'));
        doc.font('Helvetica-Bold').text('Vendor:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + purchase.vendorName);
        if (derivedWarehouse) {
            doc.font('Helvetica-Bold').text('Warehouse:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + derivedWarehouse);
        }
        if (vendorAddress) {
            doc.font('Helvetica-Bold').text('Address:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + vendorAddress);
        }
        if (vendorCell) {
            doc.font('Helvetica-Bold').text('Cell:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + vendorCell);
        }
        if (vendorPhone) {
            doc.font('Helvetica-Bold').text('PTCL:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + vendorPhone);
        }
        const modeOfPurchase = purchase.modeOfPurchase || 'local';
        const modeLabel = modeOfPurchase === 'outside_city' ? 'Outside City' : 'Local';
        doc.font('Helvetica-Bold').text('Mode of Purchase:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + modeLabel);
        if (modeOfPurchase === 'outside_city') {
            if (purchase.bookingNo) {
                doc.font('Helvetica-Bold').text('Booking No:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + String(purchase.bookingNo));
            }
            if (purchase.bookingCompany) {
                doc.font('Helvetica-Bold').text('Booking Company:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + purchase.bookingCompany);
            }
        }
        if (purchase.remarks) {
            doc.font('Helvetica-Bold').text('Remarks:', 50, doc.y, { continued: true }).font('Helvetica')
                .text('  ' + purchase.remarks, { width: 480 });
        }
        doc.font('Helvetica-Bold').text('Generated:', 50, doc.y, { continued: true }).font('Helvetica').text('  ' + new Date().toLocaleString('en-PK'));
        doc.moveDown(0.7);

        const itemsWithSerials = purchase.items.map((item, idx) => ({
            ...item,
            serialNo: idx + 1,
        }));

        const pieceItems = itemsWithSerials.filter(i => i.pricingMode === 'piece');
        const inchItems = itemsWithSerials.filter(i => i.pricingMode === 'inch');

        let currentPageNumber = 1;
        const getPageBottomY = () => {
            const defaultBottomY = doc.page.height - doc.page.margins.bottom - 70;
            if (currentPageNumber <= 1) return defaultBottomY;
            const reserveForFourRows = 68;
            return defaultBottomY - reserveForFourRows;
        };

        function renderPieceSection(sectionTitle: string, items: typeof itemsWithSerials) {
            if (items.length === 0) return;
            const rowHeight = 14;

            const drawTableHeader = () => {
                const top = doc.y;
                doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.primary);
                doc.text('S.No', 50, top, { width: 35, lineBreak: false });
                doc.text('Product', 85, top, { width: 185, lineBreak: false });
                doc.text('Qty', 280, top, { width: 60, align: 'center', lineBreak: false });
                doc.text('Unit Price', 348, top, { width: 100, align: 'right', lineBreak: false });
                doc.text('Subtotal', 455, top, { width: 95, align: 'right', lineBreak: false });
                const dividerY = top + 14;
                doc.moveTo(50, dividerY).lineTo(550, dividerY).strokeColor(colors.line).lineWidth(0.9).stroke();
                doc.y = dividerY + 6;
            };

            doc.moveDown(0.4);
            doc.fontSize(11).font('Helvetica-Bold').fillColor(colors.accent).text(sectionTitle, 50);
            doc.fillColor('black').moveDown(0.25);
            drawTableHeader();

            doc.font('Helvetica').fontSize(10).fillColor(colors.text);
            let total = 0;

            // Group items by brand
            const brandGroups: { [brand: string]: typeof itemsWithSerials } = {};
            items.forEach((item) => {
                const brand = item.product.subCategory?.brandGroup?.trim() || item.product.subCategory?.prefix || 'Other';
                if (!brandGroups[brand]) {
                    brandGroups[brand] = [];
                }
                brandGroups[brand].push(item);
            });

            for (const [brand, groupItems] of Object.entries(brandGroups)) {
                for (const item of groupItems) {
                    doc.font('Helvetica').fontSize(10);
                    const nameHeight = doc.heightOfString(item.product.name || '-', { width: 185 });
                    const currentRowHeight = Math.max(nameHeight, 14);

                    if (doc.y + currentRowHeight + 6 > getPageBottomY()) {
                        doc.addPage();
                        currentPageNumber += 1;
                        doc.y = 50;
                        doc.fontSize(11).font('Helvetica-Bold').fillColor(colors.accent).text(`${sectionTitle} (cont.)`, 50);
                        doc.fillColor('black').moveDown(0.25);
                        drawTableHeader();
                        doc.font('Helvetica').fontSize(10).fillColor(colors.text);
                    }

                    const y = doc.y;
                    doc.text(item.serialNo ? String(item.serialNo) : '—', 50, y, { width: 35, lineBreak: false });
                    doc.text(item.product.name || '-', 85, y, { width: 185, ellipsis: true, lineBreak: false });
                    doc.text(String(item.quantity), 280, y, { width: 60, align: 'center', lineBreak: false });
                    doc.text(`Rs. ${Number(item.unitPrice).toFixed(2)}`, 348, y, { width: 100, align: 'right', lineBreak: false });
                    doc.text(`Rs. ${Number(item.subtotal).toFixed(2)}`, 455, y, { width: 95, align: 'right', lineBreak: false });

                    const rowDividerY = y + currentRowHeight;
                    doc.moveTo(50, rowDividerY).lineTo(550, rowDividerY).strokeColor(colors.rowLine).lineWidth(0.7).stroke();
                    doc.y = rowDividerY + 3;
                    total += Number(item.subtotal);
                }

                // Print brand summary row for Piece brand
                let bPrice = 0;
                groupItems.forEach(gi => {
                    bPrice += Number(gi.subtotal);
                });

                if (doc.y + 25 > getPageBottomY()) {
                    doc.addPage();
                    currentPageNumber += 1;
                    doc.y = 50;
                }

                doc.font('Helvetica-Bold').fontSize(9).fillColor(colors.muted);
                const pPriceY = doc.y;
                doc.text(`${brand} Total Price:`, 50, pPriceY, { width: 400, align: 'right', lineBreak: false });
                doc.text(`Rs. ${bPrice.toFixed(2)}`, 455, pPriceY, { width: 95, align: 'right', lineBreak: false });
                doc.moveDown(1.1);
                doc.strokeColor(colors.rowLine).lineWidth(1.2).moveTo(50, doc.y).lineTo(550, doc.y).stroke();
                doc.moveDown(0.35);
                doc.font('Helvetica').fontSize(10).fillColor(colors.text);
            }

            doc.strokeColor(colors.rowLine).lineWidth(1).moveTo(350, doc.y).lineTo(550, doc.y).stroke();
            doc.moveDown(0.3);
            doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.muted);
            const pSubY = doc.y;
            doc.text(`Subtotal:`, 50, pSubY, { width: 400, align: 'right', lineBreak: false });
            doc.text(`Rs. ${total.toFixed(2)}`, 455, pSubY, { width: 95, align: 'right', lineBreak: false });
            doc.fillColor('black').moveDown(1.2);
        }

        function renderInchSection(sectionTitle: string, items: typeof itemsWithSerials) {
            if (items.length === 0) return;
            const rowHeight = 14;

            const drawTableHeader = () => {
                const top = doc.y;
                doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.primary);
                doc.text('S.No', 50, top, { width: 35, lineBreak: false });
                doc.text('Product', 85, top, { width: 110, lineBreak: false });
                doc.text('Price/Inch', 200, top, { width: 60, align: 'right', lineBreak: false });
                doc.text('Qty', 265, top, { width: 40, align: 'center', lineBreak: false });
                doc.text('Inches Qty', 310, top, { width: 65, align: 'right', lineBreak: false });
                doc.text('Unit Price', 380, top, { width: 80, align: 'right', lineBreak: false });
                doc.text('Subtotal', 465, top, { width: 85, align: 'right', lineBreak: false });
                const dividerY = top + 14;
                doc.moveTo(50, dividerY).lineTo(550, dividerY).strokeColor(colors.line).lineWidth(0.9).stroke();
                doc.y = dividerY + 6;
            };

            doc.moveDown(0.4);
            doc.fontSize(11).font('Helvetica-Bold').fillColor(colors.accent).text(sectionTitle, 50);
            doc.fillColor('black').moveDown(0.25);
            drawTableHeader();

            doc.font('Helvetica').fontSize(10).fillColor(colors.text);
            let total = 0;
            let totalInches = 0;

            // Group items by brand
            const brandGroups: { [brand: string]: typeof itemsWithSerials } = {};
            items.forEach((item) => {
                const brand = item.product.subCategory?.brandGroup?.trim() || item.product.subCategory?.prefix || 'Other';
                if (!brandGroups[brand]) {
                    brandGroups[brand] = [];
                }
                brandGroups[brand].push(item);
            });

            for (const [brand, groupItems] of Object.entries(brandGroups)) {
                for (const item of groupItems) {
                    doc.font('Helvetica').fontSize(10);
                    const nameHeight = doc.heightOfString(item.product.name || '-', { width: 110 });
                    const currentRowHeight = Math.max(nameHeight, 14);

                    if (doc.y + currentRowHeight + 6 > getPageBottomY()) {
                        doc.addPage();
                        currentPageNumber += 1;
                        doc.y = 50;
                        doc.fontSize(11).font('Helvetica-Bold').fillColor(colors.accent).text(`${sectionTitle} (cont.)`, 50);
                        doc.fillColor('black').moveDown(0.25);
                        drawTableHeader();
                        doc.font('Helvetica').fontSize(10).fillColor(colors.text);
                    }

                    const y = doc.y;
                    const inchesPerPiece = getProductInchesPerPiece(item.product);
                    const inchesQty = inchesPerPiece * item.quantity;

                    doc.text(item.serialNo ? String(item.serialNo) : '—', 50, y, { width: 35, lineBreak: false });
                    doc.text(item.product.name || '-', 85, y, { width: 110, ellipsis: true, lineBreak: false });
                    doc.text(`Rs. ${Number(item.priceInput).toFixed(2)}`, 200, y, { width: 60, align: 'right', lineBreak: false });
                    doc.text(String(item.quantity), 265, y, { width: 40, align: 'center', lineBreak: false });
                    doc.text(inchesQty.toFixed(2), 310, y, { width: 65, align: 'right', lineBreak: false });
                    doc.text(`Rs. ${Number(item.unitPrice).toFixed(2)}`, 380, y, { width: 80, align: 'right', lineBreak: false });
                    doc.text(`Rs. ${Number(item.subtotal).toFixed(2)}`, 465, y, { width: 85, align: 'right', lineBreak: false });

                    const rowDividerY = y + currentRowHeight;
                    doc.moveTo(50, rowDividerY).lineTo(550, rowDividerY).strokeColor(colors.rowLine).lineWidth(0.7).stroke();
                    doc.y = rowDividerY + 3;
                    total += Number(item.subtotal);
                    totalInches += inchesQty;
                }

                // Print brand summary row for Inch brand
                let bInches = 0;
                let bPrice = 0;
                const bPriceInputs: number[] = [];
                groupItems.forEach(gi => {
                    bPrice += Number(gi.subtotal);
                    const inchesPerPiece = getProductInchesPerPiece(gi.product);
                    bInches += inchesPerPiece * gi.quantity;
                    const pInput = Number(gi.priceInput);
                    if (!bPriceInputs.includes(pInput)) {
                        bPriceInputs.push(pInput);
                    }
                });

                if (doc.y + 35 > getPageBottomY()) {
                    doc.addPage();
                    currentPageNumber += 1;
                    doc.y = 50;
                }

                doc.font('Helvetica-Bold').fontSize(9).fillColor(colors.muted);
                if (bInches > 0) {
                    const inchY = doc.y;
                    doc.text(`${brand} Total Inches:`, 50, inchY, { width: 410, align: 'right', lineBreak: false });
                    doc.text(bInches.toFixed(2), 465, inchY, { width: 85, align: 'right', lineBreak: false });
                    doc.moveDown(1.1);
                }
                const priceLabelSuffix = bPriceInputs.length > 0 ? ` @ ${bPriceInputs.join(', ')}` : '';
                const priceY = doc.y;
                doc.text(`${brand} Total Price${priceLabelSuffix}:`, 50, priceY, { width: 410, align: 'right', lineBreak: false });
                doc.text(`Rs. ${bPrice.toFixed(2)}`, 465, priceY, { width: 85, align: 'right', lineBreak: false });
                doc.moveDown(1.1);
                doc.strokeColor(colors.rowLine).lineWidth(1.2).moveTo(50, doc.y).lineTo(550, doc.y).stroke();
                doc.moveDown(0.35);
                doc.font('Helvetica').fontSize(10).fillColor(colors.text);
            }

            doc.strokeColor(colors.rowLine).lineWidth(1).moveTo(350, doc.y).lineTo(550, doc.y).stroke();
            doc.moveDown(0.3);
            doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.muted);
            const inchSubY = doc.y;
            doc.text(`Subtotal:`, 50, inchSubY, { width: 410, align: 'right', lineBreak: false });
            doc.text(`Rs. ${total.toFixed(2)}`, 465, inchSubY, { width: 85, align: 'right', lineBreak: false });
            doc.fillColor('black').moveDown(1.2);
        }

        renderPieceSection('Price Per Piece', pieceItems);
        renderInchSection('Price Per Inch', inchItems);

        // ── Totals ──
        if (doc.y + 35 > getPageBottomY()) {
            doc.addPage();
            currentPageNumber += 1;
            doc.y = 50;
        }

        doc.moveDown(0.5);
        doc.moveTo(360, doc.y).lineTo(550, doc.y).strokeColor(colors.accent).lineWidth(1.1).stroke();
        doc.moveDown(0.35);
        doc.font('Helvetica-Bold').fontSize(11).fillColor(colors.text);
        const grandTotalY = doc.y;
        doc.text(`Total:`, 50, grandTotalY, { width: 410, align: 'right', lineBreak: false });
        doc.text(
            `Rs. ${Number(purchase.totalAmount).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
            465,
            grandTotalY,
            { width: 85, align: 'right', lineBreak: false }
        );

        drawPdfFooter(doc, printMode);
        doc.end();

    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET single purchase
router.get('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const purchase = await prisma.purchase.findUnique({
            where: { id },
            include: {
                items: {
                    include: { product: { select: { name: true } } },
                },
            },
        });

        if (!purchase) return res.status(404).json({ error: 'Purchase not found' });
        res.json(purchase);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// PUT update purchase (vendor, warehouse, items, purchaseDate)
router.put('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const { vendorName, warehouse, items, purchaseDate, remarks, modeOfPurchase, bookingNo, bookingCompany } = req.body;

        if (!vendorName || !warehouse || !items || !items.length) {
            return res.status(400).json({ error: 'vendorName, warehouse and items are required' });
        }

        for (const item of items) {
            if (!item.productId || item.quantity == null || item.unitPrice == null) {
                return res.status(400).json({ error: 'Each item must have productId, quantity and unitPrice' });
            }
            if (Number(item.quantity) < 0) {
                return res.status(400).json({ error: 'Quantity cannot be negative' });
            }
        }

        const parsedBookingNo = bookingNo !== undefined && bookingNo !== null && bookingNo !== '' ? Number(bookingNo) : null;

        const updated = await prisma.$transaction(async (tx) => {
            const existingPurchase = await tx.purchase.findUnique({
                where: { id },
                include: { items: true },
            });
            if (!existingPurchase) throw new Error('Purchase not found');

            const normalizedItems = items
                .map((item: any) => ({
                    ...item,
                    quantity: Number(item.quantity),
                    unitPrice: Number(item.unitPrice),
                    priceInput: item.priceInput == null ? Number(item.unitPrice) : Number(item.priceInput),
                }))
                .filter((item: any) => item.quantity > 0);

            if (normalizedItems.length === 0) {
                throw new Error('At least one item must have quantity greater than 0');
            }

            // Revert stock from old purchase items first
            for (const oldItem of existingPurchase.items) {
                await tx.product.update({
                    where: { id: oldItem.productId },
                    data: { currentStock: { decrement: oldItem.quantity } },
                });
            }

            await tx.stockMovement.deleteMany({
                where: {
                    referenceId: id,
                    OR: [
                        { referenceType: 'purchase' },
                        { referenceType: { startsWith: 'purchase:' } },
                    ],
                },
            });
            await tx.purchaseItem.deleteMany({ where: { purchaseId: id } });

            let totalAmount = 0;
            for (const item of normalizedItems) {
                const product = await tx.product.findUnique({ where: { id: item.productId } });
                if (!product) throw new Error(`Product ${item.productId} not found.`);
                if (!product.isActive) throw new Error(`Product ${product.name} is inactive.`);

                const unitPrice = item.unitPrice;
                const subtotal = unitPrice * item.quantity;
                totalAmount += subtotal;

                await tx.purchaseItem.create({
                    data: {
                        purchaseId: id,
                        productId: item.productId,
                        quantity: item.quantity,
                        unitPrice,
                        subtotal,
                        pricingMode: item.pricingMode ?? 'piece',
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
                        referenceId: id,
                        movementDate: new Date(),
                    },
                });

                await tx.product.update({
                    where: { id: item.productId },
                    data: { currentStock: { increment: item.quantity } },
                });
            }

            const updatedPurchase = await tx.purchase.update({
                where: { id },
                data: {
                    vendorName,
                    warehouse,
                    totalAmount,
                    purchaseDate: purchaseDate ? new Date(purchaseDate) : existingPurchase.purchaseDate,
                    remarks: remarks !== undefined ? (remarks || null) : existingPurchase.remarks,
                    modeOfPurchase: modeOfPurchase !== undefined ? (modeOfPurchase || null) : existingPurchase.modeOfPurchase,
                    bookingNo: parsedBookingNo !== null ? parsedBookingNo : (bookingNo === null || bookingNo === '' ? null : existingPurchase.bookingNo),
                    bookingCompany: bookingCompany !== undefined ? (bookingCompany || null) : existingPurchase.bookingCompany,
                },
                include: {
                    items: {
                        include: { product: { select: { name: true } } },
                    },
                },
            });

            const vendor = await tx.vendor.findFirst({ where: { name: vendorName } });
            if (vendor) {
                await tx.purchaseLedgerEntry.updateMany({
                    where: { purchaseId: id },
                    data: {
                        vendorId: vendor.id,
                        vendorName,
                        description: `Invoice #${updatedPurchase.invoiceNumber} — Purchase`,
                        entryType: 'CREDIT',
                        debit: 0,
                        credit: updatedPurchase.totalAmount,
                        entryDate: updatedPurchase.purchaseDate,
                    },
                });
            }

            return updatedPurchase;
        });

        res.json(updated);
    } catch (error: any) {
        if (error.message === 'Purchase not found') {
            return res.status(404).json({ error: 'Purchase not found' });
        }
        res.status(400).json({ error: safeClientError(error) });
    }
});

// DELETE purchase
router.delete('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;

        await prisma.$transaction(async (tx) => {
            const purchase = await tx.purchase.findUnique({
                where: { id },
                include: { items: true },
            });
            if (!purchase) throw new Error('Purchase not found');

            for (const item of purchase.items) {
                await tx.product.update({
                    where: { id: item.productId },
                    data: { currentStock: { decrement: item.quantity } },
                });
            }

            await tx.stockMovement.deleteMany({
                where: {
                    referenceId: id,
                    OR: [
                        { referenceType: 'purchase' },
                        { referenceType: { startsWith: 'purchase:' } },
                    ],
                },
            });
            await tx.purchaseLedgerEntry.deleteMany({ where: { purchaseId: id } });
            await tx.purchaseItem.deleteMany({ where: { purchaseId: id } });
            await tx.purchase.delete({ where: { id } });
        });

        res.json({ message: 'Purchase deleted' });
    } catch (error: any) {
        if (error.message === 'Purchase not found') {
            return res.status(404).json({ error: 'Purchase not found' });
        }
        res.status(400).json({ error: safeClientError(error) });
    }
});

// PATCH update purchase remarks
router.patch('/:id/remarks', async (req: Request, res: Response) => {
    try {
        const id = req.params.id;
        const { remarks, modeOfPurchase, bookingNo, bookingCompany } = req.body;

        if (remarks != null && typeof remarks !== 'string') {
            return res.status(400).json({ error: 'remarks must be a string' });
        }
        if (modeOfPurchase != null && typeof modeOfPurchase !== 'string') {
            return res.status(400).json({ error: 'modeOfPurchase must be a string' });
        }
        if (bookingCompany != null && typeof bookingCompany !== 'string') {
            return res.status(400).json({ error: 'bookingCompany must be a string' });
        }

        let parsedBookingNo: number | null = null;
        if (bookingNo != null && bookingNo !== '') {
            parsedBookingNo = Number(bookingNo);
            if (!Number.isInteger(parsedBookingNo) || parsedBookingNo < 0) {
                return res.status(400).json({ error: 'bookingNo must be a non-negative integer' });
            }
        }

        const normalized = typeof remarks === 'string' ? remarks.trim() : '';

        const updated = await prisma.purchase.update({
            where: { id },
            data: {
                remarks: normalized ? normalized : null,
                modeOfPurchase: modeOfPurchase || 'local',
                bookingNo: parsedBookingNo,
                bookingCompany: bookingCompany?.trim() || null,
            },
        });

        res.json(updated);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

export default router;
