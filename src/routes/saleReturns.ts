import { safeClientError } from '../lib/safeClientError';
import { Router, Request, Response } from 'express';
import PDFDocument from 'pdfkit';
import prisma from '../lib/db';
import { drawPdfFooter, drawPdfLetterhead, ensureSpaceForFooter, resolvePdfTheme, getPdfColors } from '../lib/pdf-branding';

const router = Router();

function wrapPdfTextLines(doc: PDFKit.PDFDocument, text: string, maxWidth: number): string[] {
    const paragraphs = String(text || '—').split(/\n+/);
    const lines: string[] = [];

    for (const paragraph of paragraphs) {
        const words = paragraph.trim().split(/\s+/).filter(Boolean);
        if (words.length === 0) {
            lines.push('');
            continue;
        }

        let current = '';
        for (const word of words) {
            const candidate = current ? `${current} ${word}` : word;
            if (!current || doc.widthOfString(candidate) <= maxWidth) {
                current = candidate;
            } else {
                lines.push(current);
                current = word;
            }
        }

        if (current) lines.push(current);
    }

    return lines.length > 0 ? lines : ['—'];
}

// GET single sale return PDF
router.get('/pdf/entry/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
        const colors = getPdfColors(printMode);

        const saleReturn = await prisma.saleReturn.findUnique({
            where: { id },
            include: {
                items: {
                    include: { product: { select: { name: true } } },
                },
            },
        });

        if (!saleReturn) return res.status(404).json({ error: 'Sale return not found' });

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        const safe = saleReturn.customerName.replace(/[^a-z0-9]/gi, '-').toLowerCase();
        res.setHeader('Content-Disposition', `attachment; filename=sale-return-${safe}-#${saleReturn.returnNumber}.pdf`);
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, 'Sale Return Invoice', printMode);
        doc.fontSize(18).font('Helvetica-Bold').fillColor(colors.primary).text('Sale Return Invoice');
        doc.moveDown(0.5);
        doc.fontSize(11).font('Helvetica').fillColor(colors.text);
        doc.text(`Return #: #${saleReturn.returnNumber}`);
        doc.text(`Date: ${new Date(saleReturn.returnDate).toLocaleDateString('en-PK', { day: '2-digit', month: 'short', year: 'numeric' })}`);
        doc.text(`Customer: ${saleReturn.customerName}`);
        if (saleReturn.reason) doc.text(`Reason: ${saleReturn.reason}`);
        doc.moveDown(0.8);

        const headerY = doc.y;
        doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.primary)
            .text('Product', 50, headerY, { width: 250 })
            .text('Qty', 305, headerY, { width: 55, align: 'right' })
            .text('Unit Price (Rs.)', 365, headerY, { width: 85, align: 'right' })
            .text('Subtotal (Rs.)', 455, headerY, { width: 95, align: 'right' });
        doc.moveTo(50, headerY + 14).lineTo(550, headerY + 14).strokeColor(colors.line).lineWidth(0.9).stroke();

        let y = headerY + 20;
        doc.font('Helvetica').fontSize(9.5).fillColor(colors.text);
        for (const item of saleReturn.items) {
            doc.text(item.product.name, 50, y, { width: 250, ellipsis: true });
            doc.text(String(item.quantity), 305, y, { width: 55, align: 'right' });
            doc.text(Number(item.unitPrice).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), 365, y, { width: 85, align: 'right' });
            doc.text(Number(item.subtotal).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), 455, y, { width: 95, align: 'right' });

            const rowDividerY = y + 14;
            doc.moveTo(50, rowDividerY).lineTo(550, rowDividerY).strokeColor(colors.rowLine).lineWidth(0.7).stroke();
            y += 20;
        }
        doc.y = y + 2;

        doc.moveDown(0.4);
        doc.moveTo(360, doc.y).lineTo(550, doc.y).strokeColor(colors.accent).lineWidth(1.2).stroke();
        doc.moveDown(0.35);
        doc.font('Helvetica-Bold').fontSize(11)
            .text(
                `Total Refund: Rs. ${Number(saleReturn.totalAmount).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
                360,
                doc.y,
                { width: 190, align: 'right' },
            );

        ensureSpaceForFooter(doc);
        drawPdfFooter(doc, printMode);
        doc.end();
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET customer sale returns summary PDF
router.get('/pdf/customer', async (req: Request, res: Response) => {
    try {
        const customerName = String(req.query.customerName ?? '').trim();
        const theme = resolvePdfTheme(req.query.theme);
        const printMode = String(req.query.printMode ?? '').toLowerCase() === 'bw' ? 'bw' : 'color';
        const colors = getPdfColors(printMode);
        if (!customerName) return res.status(400).json({ error: 'customerName is required' });

        const where = {
            customerName: { equals: customerName },
        };

        const [returns, aggregate] = await Promise.all([
            prisma.saleReturn.findMany({
                where,
                include: {
                    items: {
                        include: { product: { select: { name: true } } },
                    },
                },
                orderBy: { returnDate: 'desc' },
                take: 2000,
            }),
            prisma.saleReturn.aggregate({
                where,
                _sum: { totalAmount: true },
            }),
        ]);

        if (returns.length === 0) return res.status(404).json({ error: 'No sale returns found for this customer' });

        const doc = new PDFDocument({ margin: 50, size: 'A4' });
        res.setHeader('Content-Type', 'application/pdf');
        const safe = customerName.replace(/[^a-z0-9]/gi, '-').toLowerCase();
        res.setHeader('Content-Disposition', `attachment; filename=sale-returns-${safe}-summary.pdf`);
        doc.pipe(res);

        drawPdfLetterhead(doc, theme, 'Customer Sale Returns Report', printMode);
        doc.fontSize(18).font('Helvetica-Bold').fillColor(colors.primary).text('Customer Sale Returns Report');
        doc.moveDown(0.5);
        doc.fontSize(11).font('Helvetica').fillColor(colors.text);
        doc.text(`Customer: ${returns[0].customerName}`);
        doc.text(`Generated: ${new Date().toLocaleString('en-PK')}`);
        doc.text(`Total Returns: ${returns.length}`);
        doc.moveDown(0.8);

        const drawSummaryHeader = (headerY: number) => {
            doc.font('Helvetica-Bold').fontSize(10).fillColor(colors.primary)
                .text('Return #', 50, headerY, { width: 72 })
                .text('Date', 127, headerY, { width: 86 })
                .text('Items', 218, headerY, { width: 180 })
                .text('Reason', 403, headerY, { width: 62, ellipsis: true })
                .text('Total Refund', 470, headerY, { width: 80, align: 'right' });
            doc.moveTo(50, headerY + 14).lineTo(550, headerY + 14).strokeColor(colors.line).lineWidth(0.9).stroke();
            doc.font('Helvetica').fontSize(9).fillColor(colors.text);
            return headerY + 20;
        };

        let y = drawSummaryHeader(doc.y);
        const lineHeight = Math.max(10, doc.currentLineHeight(true));
        const pageBottomY = 720;

        for (const entry of returns) {
            const itemsLabel = entry.items.map((item) => `${item.product.name} x ${item.quantity}`).join(', ');
            const reasonLabel = entry.reason ?? '—';
            const itemsLines = wrapPdfTextLines(doc, itemsLabel || '—', 180);
            const reasonLines = wrapPdfTextLines(doc, reasonLabel, 62);

            let itemsIndex = 0;
            let reasonIndex = 0;
            let firstSegment = true;

            while (itemsIndex < itemsLines.length || reasonIndex < reasonLines.length) {
                if (y + lineHeight + 8 > pageBottomY) {
                    doc.addPage();
                    y = drawSummaryHeader(50);
                }

                const remainingItems = itemsLines.length - itemsIndex;
                const remainingReasons = reasonLines.length - reasonIndex;
                const remainingLines = Math.max(remainingItems, remainingReasons, 1);

                const availableHeight = pageBottomY - y - 6;
                const maxLinesThisPage = Math.max(1, Math.floor(availableHeight / lineHeight));
                const segmentLines = Math.max(1, Math.min(remainingLines, maxLinesThisPage));

                const segmentItems = itemsLines.slice(itemsIndex, itemsIndex + segmentLines).join('\n') || '—';
                const segmentReason = reasonLines.slice(reasonIndex, reasonIndex + segmentLines).join('\n') || '—';

                if (firstSegment) {
                    doc.text(`#${entry.returnNumber}`, 50, y, { width: 72 });
                    doc.text(new Date(entry.returnDate).toLocaleDateString('en-PK', { day: '2-digit', month: 'short', year: 'numeric' }), 127, y, { width: 86 });
                    doc.text(
                        Number(entry.totalAmount).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
                        470,
                        y,
                        { width: 80, align: 'right' },
                    );
                }

                doc.text(segmentItems, 218, y, { width: 180 });
                doc.text(segmentReason, 403, y, { width: 62 });

                const segmentHeight = segmentLines * lineHeight;
                const rowDividerY = y + segmentHeight + 2;
                doc.moveTo(50, rowDividerY).lineTo(550, rowDividerY).strokeColor(colors.rowLine).lineWidth(0.7).stroke();
                y = rowDividerY + 4;

                itemsIndex += segmentLines;
                reasonIndex += segmentLines;
                firstSegment = false;
            }
        }

        doc.y = y + 2;
        doc.moveDown(0.4);
        doc.moveTo(350, doc.y).lineTo(550, doc.y).strokeColor(colors.accent).lineWidth(1.2).stroke();
        doc.moveDown(0.35);
        doc.font('Helvetica-Bold').fontSize(11)
            .text(
                `Total Refund: Rs. ${Number(aggregate._sum.totalAmount ?? 0).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
                350,
                doc.y,
                { width: 200, align: 'right' },
            );

        ensureSpaceForFooter(doc);
        drawPdfFooter(doc, printMode);
        doc.end();
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET all sale returns with pagination
router.get('/', async (req: Request, res: Response) => {
    try {
        const page = parseInt(req.query.page as string) || 1;
        const limitRaw = parseInt(req.query.limit as string) || 20;
        if (limitRaw < 1) return res.status(400).json({ error: 'limit must be at least 1' });
        if (limitRaw > 200) return res.status(400).json({ error: 'limit too high. Maximum allowed is 200 rows per request.' });
        const limit = limitRaw;
        const search = req.query.search as string;

        const where: any = {};
        if (search) {
            where.OR = [
                { customerName: { contains: search } },
            ];
        }

        const [returns, total] = await Promise.all([
            prisma.saleReturn.findMany({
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
            prisma.saleReturn.count({ where }),
        ]);

        res.json({
            returns,
            total,
            page,
            totalPages: Math.ceil(total / limit),
        });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// GET single sale return
router.get('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const result = await prisma.saleReturn.findUnique({
            where: { id },
            include: {
                items: {
                    include: { product: { select: { name: true } } },
                },
            },
        });
        if (!result) return res.status(404).json({ error: 'Sale return not found' });
        res.json(result);
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

// POST create sale return
router.post('/', async (req: Request, res: Response) => {
    try {
        const { customerName, items, returnDate, reason, saleId } = req.body;

        if (!customerName || !items || !items.length) {
            return res.status(400).json({ error: 'customerName and items are required' });
        }
        for (const item of items) {
            if (!item.productId || !item.quantity || item.unitPrice == null) {
                return res.status(400).json({ error: 'Each item must have productId, quantity and unitPrice' });
            }
        }

        // Sequential return number per customer
        const existingCount = await prisma.saleReturn.count({ where: { customerName } });
        const returnNumber = existingCount + 1;

        const parsedDate = returnDate ? new Date(returnDate) : new Date();
        const totalAmount = items.reduce(
            (sum: number, item: any) => sum + Number(item.unitPrice) * Number(item.quantity),
            0,
        );

        const saleReturn = await prisma.$transaction(async (tx) => {
            const created = await tx.saleReturn.create({
                data: {
                    returnNumber,
                    returnDate: parsedDate,
                    customerName,
                    totalAmount,
                    reason: reason || null,
                    saleId: saleId || null,
                    items: {
                        create: await Promise.all(
                            items.map(async (item: any) => ({
                                productId: item.productId,
                                quantity: Number(item.quantity),
                                unitPrice: Number(item.unitPrice),
                                subtotal: Number(item.unitPrice) * Number(item.quantity),
                            })),
                        ),
                    },
                },
                include: {
                    items: { include: { product: { select: { name: true } } } },
                },
            });

            // Restore stock for each item
            for (const item of items) {
                await tx.product.update({
                    where: { id: item.productId },
                    data: { currentStock: { increment: Number(item.quantity) } },
                });
                await tx.stockMovement.create({
                    data: {
                        productId: item.productId,
                        movementType: 'IN',
                        quantity: Number(item.quantity),
                        referenceType: 'RETURN',
                        referenceId: created.id,
                        movementDate: parsedDate,
                    },
                });
            }

            // Create ledger entry
            const customer = await tx.customer.findFirst({ where: { name: customerName } });
            if (customer) {
                await tx.ledgerEntry.create({
                    data: {
                        customerId: customer.id,
                        customerName,
                        description: `Sale Return #${returnNumber} — Return`,
                        entryType: 'DEBIT',
                        debit: totalAmount,
                        credit: 0,
                        entryDate: parsedDate,
                        saleReturnId: created.id,
                    },
                });
            }

            return created;
        });

        res.status(201).json(saleReturn);
    } catch (error: any) {
        res.status(400).json({ error: safeClientError(error) });
    }
});

// PUT update sale return
router.put('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;
        const { customerName, items, returnDate, reason, saleId } = req.body;

        if (!customerName || !items || !items.length) {
            return res.status(400).json({ error: 'customerName and items are required' });
        }

        for (const item of items) {
            if (!item.productId || item.quantity == null || item.unitPrice == null) {
                return res.status(400).json({ error: 'Each item must have productId, quantity and unitPrice' });
            }
            if (Number(item.quantity) <= 0) {
                return res.status(400).json({ error: 'Quantity must be greater than 0' });
            }
        }

        const parsedDate = returnDate ? new Date(returnDate) : new Date();
        const normalizedItems: Array<{
            productId: string;
            quantity: number;
            unitPrice: number;
            subtotal: number;
        }> = items.map((item: any) => ({
            productId: item.productId,
            quantity: Number(item.quantity),
            unitPrice: Number(item.unitPrice),
            subtotal: Number(item.unitPrice) * Number(item.quantity),
        }));

        const updated = await prisma.$transaction(async (tx) => {
            const existing = await tx.saleReturn.findUnique({
                where: { id },
                include: { items: true },
            });

            if (!existing) throw new Error('Sale return not found');

            const oldQtyByProduct = new Map<string, number>();
            for (const oldItem of existing.items) {
                oldQtyByProduct.set(
                    oldItem.productId,
                    (oldQtyByProduct.get(oldItem.productId) ?? 0) + oldItem.quantity,
                );
            }

            const newQtyByProduct = new Map<string, number>();
            for (const newItem of normalizedItems) {
                newQtyByProduct.set(
                    newItem.productId,
                    (newQtyByProduct.get(newItem.productId) ?? 0) + newItem.quantity,
                );
            }

            const allProductIds = new Set<string>([
                ...Array.from(oldQtyByProduct.keys()),
                ...Array.from(newQtyByProduct.keys()),
            ]);

            for (const productId of allProductIds) {
                const oldQty = oldQtyByProduct.get(productId) ?? 0;
                const newQty = newQtyByProduct.get(productId) ?? 0;
                const delta = newQty - oldQty;

                if (delta > 0) {
                    await tx.product.update({
                        where: { id: productId },
                        data: { currentStock: { increment: delta } },
                    });
                } else if (delta < 0) {
                    const product = await tx.product.findUnique({ where: { id: productId } });
                    if (!product) throw new Error('Product not found');
                    if (product.currentStock < Math.abs(delta)) {
                        throw new Error(`Insufficient stock for ${product.name}. Available: ${product.currentStock}, Required: ${Math.abs(delta)}`);
                    }
                    await tx.product.update({
                        where: { id: productId },
                        data: { currentStock: { decrement: Math.abs(delta) } },
                    });
                }
            }

            await tx.stockMovement.deleteMany({
                where: { referenceType: 'RETURN', referenceId: id },
            });

            await tx.saleReturnItem.deleteMany({ where: { saleReturnId: id } });

            const totalAmount = normalizedItems.reduce((sum: number, item) => sum + item.subtotal, 0);

            const result = await tx.saleReturn.update({
                where: { id },
                data: {
                    customerName,
                    returnDate: parsedDate,
                    reason: reason || null,
                    totalAmount,
                    saleId: saleId !== undefined ? (saleId || null) : undefined,
                    items: {
                        create: normalizedItems,
                    },
                },
                include: {
                    items: {
                        include: { product: { select: { name: true } } },
                    },
                },
            });

            for (const item of normalizedItems) {
                await tx.stockMovement.create({
                    data: {
                        productId: item.productId,
                        movementType: 'IN',
                        quantity: item.quantity,
                        referenceType: 'RETURN',
                        referenceId: id,
                        movementDate: parsedDate,
                    },
                });
            }

            // Sync ledger entry
            const customer = await tx.customer.findFirst({ where: { name: customerName } });
            const existingLedger = await tx.ledgerEntry.findUnique({
                where: { saleReturnId: id },
            });

            if (customer) {
                if (existingLedger) {
                    await tx.ledgerEntry.update({
                        where: { id: existingLedger.id },
                        data: {
                            customerId: customer.id,
                            customerName,
                            description: `Sale Return #${result.returnNumber} — Return`,
                            entryType: 'DEBIT',
                            debit: totalAmount,
                            credit: 0,
                            entryDate: parsedDate,
                        },
                    });
                } else {
                    await tx.ledgerEntry.create({
                        data: {
                            customerId: customer.id,
                            customerName,
                            description: `Sale Return #${result.returnNumber} — Return`,
                            entryType: 'DEBIT',
                            debit: totalAmount,
                            credit: 0,
                            entryDate: parsedDate,
                            saleReturnId: result.id,
                        },
                    });
                }
            } else {
                if (existingLedger) {
                    await tx.ledgerEntry.delete({
                        where: { id: existingLedger.id },
                    });
                }
            }

            return result;
        });

        res.json(updated);
    } catch (error: any) {
        if (error.message === 'Sale return not found') {
            return res.status(404).json({ error: 'Sale return not found' });
        }
        res.status(400).json({ error: safeClientError(error) });
    }
});

// DELETE sale return
router.delete('/:id', async (req: Request, res: Response) => {
    try {
        const id = req.params.id as string;

        const existing = await prisma.saleReturn.findUnique({
            where: { id },
            include: { items: true },
        });
        if (!existing) return res.status(404).json({ error: 'Sale return not found' });

        await prisma.$transaction(async (tx) => {
            // Reverse stock restoration
            for (const item of existing.items) {
                await tx.product.update({
                    where: { id: item.productId },
                    data: { currentStock: { decrement: item.quantity } },
                });
                await tx.stockMovement.deleteMany({
                    where: { referenceType: 'RETURN', referenceId: id, productId: item.productId },
                });
            }
            // Delete associated ledger entry
            await tx.ledgerEntry.deleteMany({
                where: { saleReturnId: id },
            });
            await tx.saleReturn.delete({ where: { id } });
        });

        res.json({ message: 'Sale return deleted' });
    } catch (error: any) {
        res.status(500).json({ error: 'Internal server error', requestId: res.locals.requestId });
    }
});

export default router;
